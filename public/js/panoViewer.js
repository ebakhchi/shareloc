/**
 * BlindView WebGL 360° Equirectangular Panorama Renderer
 * - Native resolution viewport-culled tiled LOD (up to z=5: 16384x8192 / 13312x6656)
 * - Full support for official Street View + unofficial photospheres (custom zoom pyramids)
 * - Exact pinhole perspective raycast shader (zero pole distortion, zero tile seams)
 * - 3D horizon leveling using Street View panoPitch & panoRoll
 * - Google Maps-style 1:1 drag tracking + smooth macOS-tuned wheel/pinch zoom
 */

export class PanoViewer {
  constructor(container, options = {}) {
    this.container = container;
    this.mode = options.mode || "NM"; // "Moving" | "NM" | "NMPZ" | "Custom NMPZ"
    this.onCameraChange = options.onCameraChange || null;
    this.onLoadProgress = options.onLoadProgress || null;
    this.onStepMove = options.onStepMove || null;
    this.onError = options.onError || null;

    // Camera state (degrees)
    this.heading = 0; // 0 = North, 90 = East
    this.pitch = 0;   // -85..+85
    this.fov = 75;    // vertical FOV degrees
    this.targetFov = 75;
    this.initialCamera = { heading: 0, pitch: 0, fov: 75 };

    // Inertia velocities (smoothed EMA)
    this.velHeading = 0;
    this.velPitch = 0;
    this.lastDragTime = 0;

    // Pano state
    this.mediaType = "streetview"; // "streetview" | "upload_pano" | "upload_flat"
    this.panoid = null;
    this.panoYaw = 0;
    this.panoPitch = 0;
    this.panoRoll = 0;
    this.origWidth = null;
    this.origHeight = null;
    this.zoomLevels = [];
    this.links = [];
    this.baseUScale = 1.0;
    this.baseVScale = 1.0;
    this.hasBaseTexture = false;
    this.loadGeneration = 0;

    // Viewport-culled native tile LRU cache & fetch queue
    this.tileCache = new Map(); // key "z:x:y" -> { tex, z, x, y }
    this.tileCacheMax = 128;
    this.inFlightTiles = new Set();
    this.failedTiles = new Set();
    this.tileQueue = [];
    this.activeFetches = 0;
    this.maxConcurrentFetches = 8;
    this.lastFrustumUpdate = 0;
    this.visibleTiles = [];
    this.currentTargetZ = 3;

    // Pointer state
    this.isDragging = false;
    this.lastX = 0;
    this.lastY = 0;
    this.pinchDist = null;

    this._initDOM();
    this._initWebGL();
    this._bindEvents();
    this._startLoop();
  }

  _initDOM() {
    this.container.innerHTML = "";
    this.container.style.position = "relative";
    this.container.style.overflow = "hidden";
    this.container.style.touchAction = "none";

    this.canvas = document.createElement("canvas");
    this.canvas.className = "pano-canvas";
    this.canvas.style.width = "100%";
    this.canvas.style.height = "100%";
    this.canvas.style.display = "block";
    this.container.appendChild(this.canvas);

    // Flat NMPZ image display (used only for regular non-360° uploaded JPEGs)
    this.flatWrap = document.createElement("div");
    this.flatWrap.className = "flat-photo-wrap hidden";
    this.flatImg = document.createElement("img");
    this.flatImg.className = "flat-photo-img";
    this.flatImg.alt = "Mystery location photo";
    this.flatImg.draggable = false;
    this.flatWrap.appendChild(this.flatImg);
    this.container.appendChild(this.flatWrap);

    // Moving-mode road arrows overlay
    this.arrowsLayer = document.createElement("div");
    this.arrowsLayer.className = "pano-arrows-layer";
    this.container.appendChild(this.arrowsLayer);
  }

  _initWebGL() {
    const gl =
      this.canvas.getContext("webgl", {
        antialias: true,
        preserveDrawingBuffer: true,
        alpha: false,
      }) ||
      this.canvas.getContext("experimental-webgl", {
        preserveDrawingBuffer: true,
      });

    if (!gl) {
      throw new Error("WebGL is not supported in this browser.");
    }
    this.gl = gl;
    this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;

    const vsSource = `
      attribute vec2 a_pos;
      varying vec2 v_ndc;
      void main() {
        v_ndc = a_pos;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;

    const fsSource = `
      precision highp float;
      varying vec2 v_ndc;
      uniform sampler2D u_tex;
      uniform float u_yaw;        // radians (camera heading - panoYaw)
      uniform float u_pitch;      // radians
      uniform float u_panoPitch;  // radians (capture rig pitch from level)
      uniform float u_panoRoll;   // radians (capture rig roll from level)
      uniform float u_tanHalfFov;
      uniform float u_aspect;
      uniform float u_uScale;
      uniform float u_vScale;
      uniform float u_ready;
      uniform float u_tileMode;   // 0.0 = base equirectangular, 1.0 = native 512x512 tile patch
      uniform vec4 u_tileParams;  // (x*512, y*512, levelW, levelH)

      const float PI = 3.14159265358979323846;

      void main() {
        if (u_ready < 0.5) {
          gl_FragColor = vec4(0.055, 0.067, 0.09, 1.0);
          return;
        }

        // Pinhole camera ray in camera space (+Z forward, +X right, +Y up)
        float x = v_ndc.x * u_aspect * u_tanHalfFov;
        float y = v_ndc.y * u_tanHalfFov;
        float z = 1.0;

        // Rotate by user pitch around X axis
        float cp = cos(u_pitch);
        float sp = sin(u_pitch);
        float y1 = y * cp + z * sp;
        float z1 = -y * sp + z * cp;

        // Rotate by relative yaw (heading - panoYaw) around world Y axis
        float cy = cos(u_yaw);
        float sy = sin(u_yaw);
        float rx = x * cy + z1 * sy;
        float ry = y1;
        float rz = -x * sy + z1 * cy;

        // Horizon leveling: transform level world ray into the capture rig's tilted frame
        float cp0 = cos(-u_panoPitch);
        float sp0 = sin(-u_panoPitch);
        float ly = ry * cp0 + rz * sp0;
        float lz = -ry * sp0 + rz * cp0;
        float lx = rx;

        float cr0 = cos(u_panoRoll);
        float sr0 = sin(u_panoRoll);
        float fx = lx * cr0 - ly * sr0;
        float fy = lx * sr0 + ly * cr0;
        float fz = lz;

        float len = sqrt(fx * fx + fy * fy + fz * fz);
        fx /= len;
        fy /= len;
        fz /= len;

        // Spherical coordinates -> Equirectangular UV in [0, 1)
        float lon = atan(fx, fz);
        float lat = asin(clamp(fy, -1.0, 1.0));
        float u = fract(0.5 + lon / (2.0 * PI));
        float v = clamp(0.5 - lat / PI, 0.0001, 0.9999);

        if (u_tileMode > 0.5) {
          float px = u * u_tileParams.z - u_tileParams.x;
          float py = v * u_tileParams.w - u_tileParams.y;
          if (px < -0.5 || px > 512.5 || py < -0.5 || py > 512.5) {
            discard;
          }
          vec2 tuv = clamp(vec2(px / 512.0, py / 512.0), 0.5 / 512.0, 511.5 / 512.0);
          gl_FragColor = texture2D(u_tex, tuv);
          return;
        }

        vec2 uv = vec2(u * u_uScale, v * u_vScale);
        gl_FragColor = texture2D(u_tex, uv);
      }
    `;

    const vs = this._compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSource);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error("Shader link error: " + gl.getProgramInfoLog(prog));
    }
    this.program = prog;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    const locPos = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

    this.u = {
      tex: gl.getUniformLocation(prog, "u_tex"),
      yaw: gl.getUniformLocation(prog, "u_yaw"),
      pitch: gl.getUniformLocation(prog, "u_pitch"),
      panoPitch: gl.getUniformLocation(prog, "u_panoPitch"),
      panoRoll: gl.getUniformLocation(prog, "u_panoRoll"),
      tanHalfFov: gl.getUniformLocation(prog, "u_tanHalfFov"),
      aspect: gl.getUniformLocation(prog, "u_aspect"),
      uScale: gl.getUniformLocation(prog, "u_uScale"),
      vScale: gl.getUniformLocation(prog, "u_vScale"),
      ready: gl.getUniformLocation(prog, "u_ready"),
      tileMode: gl.getUniformLocation(prog, "u_tileMode"),
      tileParams: gl.getUniformLocation(prog, "u_tileParams"),
    };

    this.baseTexture = this._createTexture();
    this.resize();
  }

  _createTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  _compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error("Shader compile error: " + gl.getShaderInfoLog(shader));
    }
    return shader;
  }

  _isLocked() {
    return this.mediaType === "upload_flat" || this.mode === "NMPZ" || this.mode === "Custom NMPZ";
  }

  _bindEvents() {
    this._onResize = () => this.resize();
    window.addEventListener("resize", this._onResize);

    // Mouse / pointer drag (1:1 Google Maps Street View tracking + subtle inertia)
    this.canvas.addEventListener("mousedown", (e) => {
      if (this._isLocked() || e.button !== 0) return;
      this.isDragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.lastDragTime = performance.now();
      this.velHeading = 0;
      this.velPitch = 0;
      this.canvas.style.cursor = "grabbing";
    });

    this._onMouseMove = (e) => {
      if (!this.isDragging || this._isLocked()) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.lastDragTime = performance.now();

      const viewH = Math.max(240, this.canvas.clientHeight || window.innerHeight);
      const degPerPx = (2 * Math.tan((this.fov * Math.PI) / 360) * (180 / Math.PI)) / viewH;

      const dH = -dx * degPerPx;
      const dP = dy * degPerPx;
      this.velHeading = this.velHeading * 0.65 + dH * 0.35;
      this.velPitch = this.velPitch * 0.65 + dP * 0.35;
      this._applyDelta(dH, dP);
    };

    this._onMouseUp = () => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.canvas.style.cursor = this._isLocked() ? "default" : "grab";
      if (performance.now() - this.lastDragTime > 65) {
        this.velHeading = 0;
        this.velPitch = 0;
      } else {
        this.velHeading = Math.max(-2.8, Math.min(2.8, this.velHeading * 0.75));
        this.velPitch = Math.max(-2.2, Math.min(2.2, this.velPitch * 0.75));
      }
    };

    window.addEventListener("mousemove", this._onMouseMove);
    window.addEventListener("mouseup", this._onMouseUp);

    // Smooth Google Maps-style wheel / trackpad zoom (tuned for macOS trackpads & mice)
    this.canvas.addEventListener(
      "wheel",
      (e) => {
        if (this._isLocked()) return;
        e.preventDefault();
        const rawDelta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
        const clamped = Math.max(-240, Math.min(240, rawDelta));
        const gain = e.ctrlKey ? 0.85 : 0.16;
        const fovDelta = clamped * gain * (this.targetFov / 75);
        this.setTargetFov(this.targetFov + fovDelta);
      },
      { passive: false }
    );

    // Touch pan & pinch zoom
    this.canvas.addEventListener(
      "touchstart",
      (e) => {
        if (this._isLocked()) return;
        if (e.touches.length === 1) {
          this.isDragging = true;
          this.lastX = e.touches[0].clientX;
          this.lastY = e.touches[0].clientY;
          this.lastDragTime = performance.now();
          this.velHeading = 0;
          this.velPitch = 0;
        } else if (e.touches.length === 2) {
          this.isDragging = false;
          this.pinchDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
        }
      },
      { passive: true }
    );

    this.canvas.addEventListener(
      "touchmove",
      (e) => {
        if (this._isLocked()) return;
        if (e.touches.length === 1 && this.isDragging) {
          const dx = e.touches[0].clientX - this.lastX;
          const dy = e.touches[0].clientY - this.lastY;
          this.lastX = e.touches[0].clientX;
          this.lastY = e.touches[0].clientY;
          this.lastDragTime = performance.now();
          const viewH = Math.max(240, this.canvas.clientHeight || window.innerHeight);
          const degPerPx = (2 * Math.tan((this.fov * Math.PI) / 360) * (180 / Math.PI)) / viewH;
          this._applyDelta(-dx * degPerPx, dy * degPerPx);
        } else if (e.touches.length === 2 && this.pinchDist) {
          const d = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY
          );
          const diff = (this.pinchDist - d) * 0.14 * (this.targetFov / 75);
          this.pinchDist = d;
          this.setTargetFov(this.targetFov + diff);
        }
      },
      { passive: true }
    );

    this.canvas.addEventListener("touchend", () => {
      this.isDragging = false;
      this.pinchDist = null;
    });
  }

  _applyDelta(dHeading, dPitch) {
    this.heading = (this.heading + dHeading + 360) % 360;
    this.pitch = Math.max(-85, Math.min(85, this.pitch + dPitch));
    this._notifyCamera();
  }

  _notifyCamera() {
    this._updateArrows();
    this._scheduleVisibleTiles(true);
    if (this.onCameraChange) {
      this.onCameraChange({
        heading: this.heading,
        pitch: this.pitch,
        fov: this.fov,
      });
    }
  }

  setMode(mode) {
    this.mode = mode;
    this.canvas.style.cursor = this._isLocked() ? "default" : "grab";
    this._updateArrows();
  }

  setTargetFov(newFov) {
    this.targetFov = Math.max(16, Math.min(100, newFov));
  }

  setFov(newFov) {
    const clamped = Math.max(16, Math.min(100, newFov));
    this.fov = clamped;
    this.targetFov = clamped;
    this._notifyCamera();
  }

  zoomIn() {
    if (this._isLocked()) return;
    this.setTargetFov(this.targetFov * 0.8);
  }

  zoomOut() {
    if (this._isLocked()) return;
    this.setTargetFov(this.targetFov * 1.25);
  }

  resetCamera() {
    this.heading = this.initialCamera.heading;
    this.pitch = this.initialCamera.pitch;
    this.fov = this.initialCamera.fov;
    this.targetFov = this.initialCamera.fov;
    this.velHeading = 0;
    this.velPitch = 0;
    this._notifyCamera();
  }

  getCamera() {
    return {
      heading: Math.round(this.heading * 10) / 10,
      pitch: Math.round(this.pitch * 10) / 10,
      fov: Math.round(this.fov * 10) / 10,
    };
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.canvas.width = Math.max(1, Math.floor(w * dpr));
    this.canvas.height = Math.max(1, Math.floor(h * dpr));
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this._scheduleVisibleTiles(true);
    this.render();
  }

  _clearTileCache() {
    const gl = this.gl;
    for (const entry of this.tileCache.values()) {
      if (entry && entry.tex) gl.deleteTexture(entry.tex);
    }
    this.tileCache.clear();
    this.inFlightTiles.clear();
    this.failedTiles.clear();
    this.tileQueue = [];
    this.visibleTiles = [];
  }

  _buildZoomLevels(pano) {
    if (Array.isArray(pano.zoomLevels) && pano.zoomLevels.length > 0) {
      return pano.zoomLevels
        .filter((l) => l && l.w > 0 && l.h > 0)
        .sort((a, b) => a.z - b.z);
    }
    // Synthesize exact pyramid from origWidth/origHeight if available
    const maxW = pano.origWidth || 16384;
    const maxH = pano.origHeight || Math.round(maxW / 2);
    const maxZ = Math.max(2, Math.min(5, Math.ceil(Math.log2(maxW / 512))));
    const levels = [];
    for (let z = 0; z <= maxZ; z++) {
      const div = Math.pow(2, maxZ - z);
      levels.push({
        z,
        w: Math.max(1, Math.round(maxW / div)),
        h: Math.max(1, Math.round(maxH / div)),
      });
    }
    return levels;
  }

  _getLevel(z) {
    if (!this.zoomLevels.length) return { z, w: Math.pow(2, z) * 512, h: Math.max(1, Math.pow(2, z - 1)) * 512 };
    const exact = this.zoomLevels.find((l) => l.z === z);
    if (exact) return exact;
    return this.zoomLevels[this.zoomLevels.length - 1];
  }

  /**
   * Load a panorama object returned by the server:
   * { panoid, heading, pitch, fov, panoYaw, panoPitch, panoRoll, origWidth, origHeight, zoomLevels, links }
   */
  async loadPanorama(pano, options = {}) {
    const gen = ++this.loadGeneration;
    this._clearTileCache();
    this.hasBaseTexture = false;

    this.mediaType = pano.mediaType || "streetview";
    this.panoid = pano.panoid || null;
    this.panoYaw = typeof pano.panoYaw === "number" ? pano.panoYaw : 0;
    this.panoPitch = typeof pano.panoPitch === "number" ? pano.panoPitch : 0;
    this.panoRoll = typeof pano.panoRoll === "number" ? pano.panoRoll : 0;
    this.origWidth = pano.origWidth || null;
    this.origHeight = pano.origHeight || null;
    this.zoomLevels = this.mediaType === "streetview" ? this._buildZoomLevels(pano) : [];
    this.links = Array.isArray(pano.links) ? pano.links : [];

    if (!options.keepCamera) {
      this.heading = typeof pano.heading === "number" ? pano.heading : this.panoYaw;
      this.pitch = typeof pano.pitch === "number" ? pano.pitch : 0;
      this.fov = typeof pano.fov === "number" ? pano.fov : 75;
      this.targetFov = this.fov;
      this.initialCamera = {
        heading: this.heading,
        pitch: this.pitch,
        fov: this.fov,
      };
    }

    this.velHeading = 0;
    this.velPitch = 0;
    this.canvas.style.cursor = this._isLocked() ? "default" : "grab";
    this._notifyCamera();

    // Case 1: Uploaded regular flat photo (locked NMPZ)
    if (this.mediaType === "upload_flat" && pano.mediaUrl) {
      this.flatWrap.classList.remove("hidden");
      this.canvas.style.visibility = "hidden";
      if (this.onLoadProgress) {
        this.onLoadProgress({ loading: true, level: 0, label: "Loading photo..." });
      }
      try {
        const img = await this._loadImage(pano.mediaUrl);
        if (gen !== this.loadGeneration) return;
        this.flatImg.src = img.src;
        if (this.onLoadProgress) {
          this.onLoadProgress({ loading: false, level: 1, label: "Ready" });
        }
      } catch {
        if (gen === this.loadGeneration && this.onError) {
          this.onError("Could not load uploaded photo.");
        }
      }
      return;
    }

    // Hide flat image overlay for 360° WebGL rendering
    this.flatWrap.classList.add("hidden");
    this.flatImg.removeAttribute("src");
    this.canvas.style.visibility = "visible";

    // Case 2: Uploaded 360° equirectangular photosphere
    if (this.mediaType === "upload_pano" && pano.mediaUrl) {
      if (this.onLoadProgress) {
        this.onLoadProgress({ loading: true, level: 0, label: "Loading 360° photosphere..." });
      }
      try {
        const img = await this._loadImage(pano.mediaUrl);
        if (gen !== this.loadGeneration) return;
        let source = img;
        // Downscale only if image exceeds GPU MAX_TEXTURE_SIZE
        if (img.naturalWidth > this.maxTextureSize || img.naturalHeight > this.maxTextureSize) {
          const scale = Math.min(
            this.maxTextureSize / img.naturalWidth,
            this.maxTextureSize / img.naturalHeight
          );
          const off = document.createElement("canvas");
          off.width = Math.max(1, Math.floor(img.naturalWidth * scale));
          off.height = Math.max(1, Math.floor(img.naturalHeight * scale));
          off.getContext("2d").drawImage(img, 0, 0, off.width, off.height);
          source = off;
        }
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.baseTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        this.baseUScale = 1.0;
        this.baseVScale = 1.0;
        this.hasBaseTexture = true;
        this.render();
        if (this.onLoadProgress) {
          this.onLoadProgress({ loading: false, level: 1, label: "Ready" });
        }
      } catch {
        if (gen === this.loadGeneration && this.onError) {
          this.onError("Could not load uploaded 360° photosphere.");
        }
      }
      return;
    }

    // Case 3: Official Street View / Unofficial Google Photosphere (tiled LOD)
    if (this.onLoadProgress) {
      this.onLoadProgress({ loading: true, level: 0, label: "Loading panorama..." });
    }

    // 1. Load fast full-sphere base layer (z=2, 8 tiles) so spinning never flashes blank
    const maxZ = this.zoomLevels[this.zoomLevels.length - 1]?.z ?? 4;
    const baseZ = Math.min(2, maxZ);
    const loadedBase = await this._loadBaseLayer(pano.panoid, baseZ, gen);
    if (gen !== this.loadGeneration) return;

    if (!loadedBase) {
      // Fallback to z=1 if z=2 failed
      const loadedFallback = await this._loadBaseLayer(pano.panoid, Math.min(1, maxZ), gen);
      if (gen !== this.loadGeneration) return;
      if (!loadedFallback && this.onError) {
        this.onError("Could not load tiles for this panorama.");
      }
    }

    // 2. Immediately fetch native high-res tiles for the current camera frustum
    this._scheduleVisibleTiles(true);
    if (this.onLoadProgress) {
      this.onLoadProgress({ loading: false, level: maxZ, label: "Ready" });
    }
  }

  async _loadBaseLayer(panoid, z, gen) {
    const level = this._getLevel(z);
    const tileSize = 512;
    const cols = Math.ceil(level.w / tileSize);
    const rows = Math.ceil(level.h / tileSize);
    const fullW = cols * tileSize;
    const fullH = rows * tileSize;

    const tasks = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        tasks.push({ x, y });
      }
    }

    const results = await Promise.all(
      tasks.map(async ({ x, y }) => {
        const url = `/api/tile?panoid=${encodeURIComponent(panoid)}&z=${z}&x=${x}&y=${y}`;
        try {
          const img = await this._loadImage(url);
          return { x, y, img };
        } catch {
          return { x, y, img: null };
        }
      })
    );

    if (gen !== this.loadGeneration) return false;
    const okCount = results.filter((r) => r.img).length;
    if (okCount === 0) return false;

    const offscreen = document.createElement("canvas");
    offscreen.width = fullW;
    offscreen.height = fullH;
    const ctx = offscreen.getContext("2d", { willReadFrequently: !this.origWidth });
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, fullW, fullH);

    for (const r of results) {
      if (r.img) ctx.drawImage(r.img, r.x * tileSize, r.y * tileSize);
    }

    let uScale = level.w / fullW;
    let vScale = level.h / fullH;
    if (!this.origWidth) {
      const detected = this._detectActiveBounds(ctx, fullW, fullH);
      uScale = detected.uScale;
      vScale = detected.vScale;
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.baseTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, offscreen);
    this.baseUScale = uScale;
    this.baseVScale = vScale;
    this.hasBaseTexture = true;
    this.render();
    return true;
  }

  _detectActiveBounds(ctx, w, h) {
    const midY = Math.floor(h * 0.4);
    const rowData = ctx.getImageData(0, midY, w, 1).data;
    let activeW = w;
    for (let x = w - 1; x >= Math.floor(w * 0.5); x--) {
      const i = x * 4;
      if (rowData[i] > 6 || rowData[i + 1] > 6 || rowData[i + 2] > 6) {
        activeW = x + 1;
        break;
      }
    }
    const midX = Math.floor(w * 0.35);
    const colData = ctx.getImageData(midX, 0, 1, h).data;
    let activeH = h;
    for (let y = h - 1; y >= Math.floor(h * 0.5); y--) {
      const i = y * 4;
      if (colData[i] > 6 || colData[i + 1] > 6 || colData[i + 2] > 6) {
        activeH = y + 1;
        break;
      }
    }
    const uScale = activeW / w;
    const vScale = activeH / h;
    return {
      uScale: uScale > 0.985 ? 1.0 : uScale,
      vScale: vScale > 0.985 ? 1.0 : vScale,
    };
  }

  // ==================== VIEWPORT-CULLED NATIVE LOD TILES ====================

  _pickTargetZoom() {
    if (!this.zoomLevels.length) return 3;
    const maxAvailZ = this.zoomLevels[this.zoomLevels.length - 1].z;
    const minTileZ = Math.min(3, maxAvailZ);

    // Physical screen pixels per vertical degree
    const screenPpd = this.canvas.height / Math.max(12, this.fov);
    // Choose smallest zoom level whose native vertical ppd >= 0.85 * screenPpd
    for (const lvl of this.zoomLevels) {
      if (lvl.z < minTileZ || lvl.z > maxAvailZ) continue;
      if (lvl.h / 180 >= screenPpd * 0.85) {
        return lvl.z;
      }
    }
    return maxAvailZ;
  }

  _ndcToEquirectUV(nx, ny) {
    const relYawRad = ((this.heading - this.panoYaw) * Math.PI) / 180;
    const pitchRad = (this.pitch * Math.PI) / 180;
    const panoPitchRad = (this.panoPitch * Math.PI) / 180;
    const panoRollRad = (this.panoRoll * Math.PI) / 180;
    const tanHalfFov = Math.tan(((this.fov * Math.PI) / 180) * 0.5);
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);

    const x = nx * aspect * tanHalfFov;
    const y = ny * tanHalfFov;
    const z = 1.0;

    const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
    const y1 = y * cp + z * sp;
    const z1 = -y * sp + z * cp;

    const cy = Math.cos(relYawRad), sy = Math.sin(relYawRad);
    const rx = x * cy + z1 * sy;
    const ry = y1;
    const rz = -x * sy + z1 * cy;

    const cp0 = Math.cos(-panoPitchRad), sp0 = Math.sin(-panoPitchRad);
    const ly = ry * cp0 + rz * sp0;
    const lz = -ry * sp0 + rz * cp0;
    const lx = rx;

    const cr0 = Math.cos(panoRollRad), sr0 = Math.sin(panoRollRad);
    const fx = lx * cr0 - ly * sr0;
    const fy = lx * sr0 + ly * cr0;
    const fz = lz;

    const len = Math.hypot(fx, fy, fz) || 1;
    const lon = Math.atan2(fx / len, fz / len);
    const lat = Math.asin(Math.max(-1, Math.min(1, fy / len)));

    let u = 0.5 + lon / (2 * Math.PI);
    u = u - Math.floor(u);
    const v = Math.max(0.0001, Math.min(0.9999, 0.5 - lat / Math.PI));
    return { u, v };
  }

  _computeVisibleTilesForLevel(level) {
    const cols = Math.ceil(level.w / 512);
    const rows = Math.ceil(level.h / 512);
    const tilesMap = new Map();

    const gx = 12;
    const gy = 9;
    const padX = (2.0 / gx) * 1.45;
    const padY = (2.0 / gy) * 1.45;

    for (let iy = 0; iy <= gy; iy++) {
      const ny = -1 + (2 * iy) / gy;
      for (let ix = 0; ix <= gx; ix++) {
        const nx = -1 + (2 * ix) / gx;
        const { u, v } = this._ndcToEquirectUV(nx, ny);
        const tx = Math.max(0, Math.min(cols - 1, Math.floor((u * level.w) / 512)));
        const ty = Math.max(0, Math.min(rows - 1, Math.floor((v * level.h) / 512)));
        const key = `${level.z}:${tx}:${ty}`;
        let info = tilesMap.get(key);
        if (!info) {
          info = {
            key,
            z: level.z,
            x: tx,
            y: ty,
            w: level.w,
            h: level.h,
            minNx: nx,
            maxNx: nx,
            minNy: ny,
            maxNy: ny,
            distSq: nx * nx + ny * ny,
          };
          tilesMap.set(key, info);
        } else {
          if (nx < info.minNx) info.minNx = nx;
          if (nx > info.maxNx) info.maxNx = nx;
          if (ny < info.minNy) info.minNy = ny;
          if (ny > info.maxNy) info.maxNy = ny;
          const d2 = nx * nx + ny * ny;
          if (d2 < info.distSq) info.distSq = d2;
        }
      }
    }

    const list = [];
    for (const info of tilesMap.values()) {
      info.minNx = Math.max(-1, info.minNx - padX);
      info.maxNx = Math.min(1, info.maxNx + padX);
      info.minNy = Math.max(-1, info.minNy - padY);
      info.maxNy = Math.min(1, info.maxNy + padY);
      list.push(info);
    }
    list.sort((a, b) => a.distSq - b.distSq);
    return list;
  }

  _scheduleVisibleTiles(force = false) {
    if (!this.panoid || !this.zoomLevels.length) return;
    const now = performance.now();
    if (!force && now - this.lastFrustumUpdate < 60) return;
    this.lastFrustumUpdate = now;

    const targetZ = this._pickTargetZoom();
    this.currentTargetZ = targetZ;
    const level = this._getLevel(targetZ);
    const vis = this._computeVisibleTilesForLevel(level);
    this.visibleTiles = vis;

    // Replace queued (not yet started) fetches with current viewport's missing tiles
    const newQueue = [];
    for (const t of vis) {
      if (this.tileCache.has(t.key)) {
        // Touch LRU
        const entry = this.tileCache.get(t.key);
        this.tileCache.delete(t.key);
        this.tileCache.set(t.key, entry);
      } else if (!this.inFlightTiles.has(t.key) && !this.failedTiles.has(t.key)) {
        newQueue.push(t);
      }
    }
    this.tileQueue = newQueue;
    this._pumpTileQueue();
  }

  _pumpTileQueue() {
    const gen = this.loadGeneration;
    const panoid = this.panoid;
    while (this.activeFetches < this.maxConcurrentFetches && this.tileQueue.length > 0) {
      const t = this.tileQueue.shift();
      if (!t || this.tileCache.has(t.key) || this.inFlightTiles.has(t.key)) continue;

      this.inFlightTiles.add(t.key);
      this.activeFetches++;
      const url = `/api/tile?panoid=${encodeURIComponent(panoid)}&z=${t.z}&x=${t.x}&y=${t.y}`;

      this._loadImage(url)
        .then((img) => {
          this.inFlightTiles.delete(t.key);
          this.activeFetches--;
          if (gen !== this.loadGeneration) return;

          const gl = this.gl;
          const tex = this._createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

          this.tileCache.set(t.key, { tex, z: t.z, x: t.x, y: t.y });
          if (this.tileCache.size > this.tileCacheMax) {
            const oldestKey = this.tileCache.keys().next().value;
            const oldest = this.tileCache.get(oldestKey);
            this.tileCache.delete(oldestKey);
            if (oldest && oldest.tex) gl.deleteTexture(oldest.tex);
          }

          this.render();
          this._pumpTileQueue();
        })
        .catch(() => {
          this.inFlightTiles.delete(t.key);
          this.failedTiles.add(t.key);
          this.activeFetches--;
          if (gen === this.loadGeneration) this._pumpTileQueue();
        });
    }
  }

  _loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Image load failed"));
      img.src = url;
    });
  }

  _updateArrows() {
    this.arrowsLayer.innerHTML = "";
    if (this.mode !== "Moving" || !this.links || this.links.length === 0) return;

    for (const link of this.links) {
      let rel = ((link.heading - this.heading + 540) % 360) - 180;
      if (Math.abs(rel) > 105) continue;

      const btn = document.createElement("button");
      btn.className = "move-arrow-btn";
      btn.title = "Move along road";
      const xPct = 50 + (rel / 95) * 38;
      btn.style.left = `${Math.max(12, Math.min(88, xPct))}%`;
      btn.innerHTML = `<span class="move-arrow-chevron" style="transform: rotate(${rel * 0.65}deg)">▲</span>`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this.onStepMove) {
          this.onStepMove(link.panoid, link.heading);
        }
      });
      this.arrowsLayer.appendChild(btn);
    }
  }

  _drawTile(gl, tex, tx, ty, levelW, levelH, minNx, maxNx, minNy, maxNy) {
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const sx = Math.max(0, Math.floor(((minNx + 1) * 0.5) * cw));
    const sy = Math.max(0, Math.floor(((minNy + 1) * 0.5) * ch));
    const ex = Math.min(cw, Math.ceil(((maxNx + 1) * 0.5) * cw));
    const ey = Math.min(ch, Math.ceil(((maxNy + 1) * 0.5) * ch));
    const sw = ex - sx;
    const sh = ey - sy;
    if (sw <= 0 || sh <= 0) return;

    gl.scissor(sx, sy, sw, sh);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform4f(this.u.tileParams, tx * 512, ty * 512, levelW, levelH);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  render() {
    const gl = this.gl;
    if (!gl || !this.program) return;
    gl.useProgram(this.program);

    const relYawDeg = this.heading - this.panoYaw;
    const yawRad = (relYawDeg * Math.PI) / 180;
    const pitchRad = (this.pitch * Math.PI) / 180;
    const panoPitchRad = (this.panoPitch * Math.PI) / 180;
    const panoRollRad = (this.panoRoll * Math.PI) / 180;
    const tanHalfFov = Math.tan(((this.fov * Math.PI) / 180) * 0.5);
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);

    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.u.tex, 0);
    gl.uniform1f(this.u.yaw, yawRad);
    gl.uniform1f(this.u.pitch, pitchRad);
    gl.uniform1f(this.u.panoPitch, panoPitchRad);
    gl.uniform1f(this.u.panoRoll, panoRollRad);
    gl.uniform1f(this.u.tanHalfFov, tanHalfFov);
    gl.uniform1f(this.u.aspect, aspect);
    gl.uniform1f(this.u.uScale, this.baseUScale);
    gl.uniform1f(this.u.vScale, this.baseVScale);
    gl.uniform1f(this.u.ready, this.hasBaseTexture ? 1.0 : 0.0);

    // Pass 1: Full-sphere base layer (z=2)
    gl.disable(gl.SCISSOR_TEST);
    gl.uniform1f(this.u.tileMode, 0.0);
    gl.bindTexture(gl.TEXTURE_2D, this.baseTexture);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    if (!this.hasBaseTexture || this.visibleTiles.length === 0) return;

    // Pass 2: Native high-res viewport tiles (with cached parent fallback if a z=5 tile is still loading)
    gl.enable(gl.SCISSOR_TEST);
    gl.uniform1f(this.u.tileMode, 1.0);

    const drawnParents = new Set();
    const readyTargetTiles = [];

    for (const t of this.visibleTiles) {
      const cached = this.tileCache.get(t.key);
      if (cached) {
        readyTargetTiles.push({ t, tex: cached.tex });
      } else if (t.z > 3) {
        // Draw cached parent tile (z-1) underneath while this z=5 tile downloads
        const pz = t.z - 1;
        const px = Math.floor(t.x / 2);
        const py = Math.floor(t.y / 2);
        const pKey = `${pz}:${px}:${py}`;
        if (!drawnParents.has(pKey) && this.tileCache.has(pKey)) {
          drawnParents.add(pKey);
          const pLvl = this._getLevel(pz);
          this._drawTile(
            gl,
            this.tileCache.get(pKey).tex,
            px,
            py,
            pLvl.w,
            pLvl.h,
            t.minNx,
            t.maxNx,
            t.minNy,
            t.maxNy
          );
        }
      }
    }

    for (const { t, tex } of readyTargetTiles) {
      this._drawTile(gl, tex, t.x, t.y, t.w, t.h, t.minNx, t.maxNx, t.minNy, t.maxNy);
    }

    gl.disable(gl.SCISSOR_TEST);
  }

  _startLoop() {
    const tick = () => {
      let moved = false;
      if (!this.isDragging && (Math.abs(this.velHeading) > 0.008 || Math.abs(this.velPitch) > 0.008)) {
        this.velHeading *= 0.84;
        this.velPitch *= 0.84;
        this._applyDelta(this.velHeading, this.velPitch);
        moved = true;
      }
      if (Math.abs(this.targetFov - this.fov) > 0.02) {
        this.fov += (this.targetFov - this.fov) * 0.3;
        this._notifyCamera();
        moved = true;
      } else if (this.fov !== this.targetFov) {
        this.fov = this.targetFov;
        this._scheduleVisibleTiles(true);
      }
      if (moved) {
        this._scheduleVisibleTiles(false);
      }
      this.render();
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  captureScreenshot() {
    if (this.mediaType === "upload_flat" && this.flatImg && this.flatImg.naturalWidth) {
      const c = document.createElement("canvas");
      c.width = this.flatImg.naturalWidth;
      c.height = this.flatImg.naturalHeight;
      c.getContext("2d").drawImage(this.flatImg, 0, 0);
      return c.toDataURL("image/png");
    }
    this.render();
    return this.canvas.toDataURL("image/png");
  }

  destroy() {
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._clearTileCache();
    window.removeEventListener("resize", this._onResize);
    window.removeEventListener("mousemove", this._onMouseMove);
    window.removeEventListener("mouseup", this._onMouseUp);
  }
}
