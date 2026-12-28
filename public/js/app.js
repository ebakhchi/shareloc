import { PanoViewer } from "./panoViewer.js?v=14";

const MODE_DESCRIPTIONS = {
  Moving: "Players can pan, zoom, and move along adjacent Street View roads.",
  NM: "Players can pan and zoom freely, but cannot move along roads.",
  NMPZ: "Camera is locked facing the default road direction (base GeoGuessr / Google Maps orientation).",
  "Custom NMPZ": "Camera is locked to your exact current perspective & zoom level.",
};

// Curated mystery Street View locations (coordinates resolved server-side, never shown to player)
const SAMPLE_MYSTERY_URLS = [
  "https://www.google.com/maps/@64.142006,-21.927229,3a,75y,130h,92t",
  "https://www.google.com/maps/@35.659482,139.700559,3a,75y,45h,90t",
  "https://www.google.com/maps/@48.856093,2.297987,3a,75y,315h,95t",
  "https://www.google.com/maps/@41.89021,12.490042,3a,75y,80h,92t",
  "https://www.google.com/maps/@37.827029,-122.499495,3a,75y,110h,90t",
];

// ==================== STATE ====================
let viewer = null;
let nmpzPreviewViewer = null;
let nmpzPreviewContext = null;
let currentMode = "NM";
let currentShowCompass = true;
let currentGuessingEnabled = false;
let currentViewId = null;
let isRecipientView = false;
let currentViewGuessId = null;
let currentPanoData = null;
let currentOriginalUrl = null;
let currentAuthorUpload = null; // { uploadId, mediaType, lat, lng, origWidth, origHeight, name }
let homeSourceTab = "link"; // "link" | "upload"
let homeUploadedItem = null;
let chalUploadedRounds = [];
let uploadLocMap = null;
let uploadLocMarker = null;
let uploadLocCoords = null;
let uploadLocPending = null;
let uploadLocCallback = null;
let hudHidden = false;

// Challenge state
let activeChallenge = null;
let chalRoundIdx = 0;
let chalResults = [];
let chalCompletedRunId = null;
let chalTimerInterval = null;
let chalTimeRemaining = 0;
let roundSubmitted = false;

// Leaflet map instances & persisted map size preference (levels 1, 2, 3)
let guessMap = null;
let guessMarker = null;
let guessCoords = null;
let resultMap = null;
let summaryMap = null;
let blindResultsMap = null;
let mapSizeLevel = (() => {
  const saved = parseInt(localStorage.getItem("bv_map_size_level") || "1", 10);
  return saved >= 1 && saved <= 3 ? saved : 1;
})();
let mapPinned = localStorage.getItem("bv_map_pinned") === "1";

// ==================== DOM HELPERS ====================
const $ = (id) => document.getElementById(id);

function showToast(msg, duration = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add("hidden"), duration);
}

function showError(id, msg) {
  const el = $(id);
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
  } else {
    el.textContent = msg;
    el.classList.remove("hidden");
  }
}

async function copyText(text, toastMsg = "Copied to clipboard!") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(toastMsg);
  } catch {
    showToast("Copy failed — select and copy manually.");
  }
}

function formatDistance(km) {
  if (km == null) return "No guess";
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 100) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString()} km`;
}

function formatTimer(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

// ==================== COMPASS TAPE ====================
function initCompassStrip() {
  const strip = $("compass-strip");
  if (strip.dataset.built) return;
  strip.dataset.built = "1";

  // Build 3 full 360° cycles (every 15° = 24 marks per cycle, 40px each = 960px per 360°)
  const labels = {
    0: { text: "N", cls: "north" },
    45: { text: "NE", cls: "" },
    90: { text: "E", cls: "cardinal" },
    135: { text: "SE", cls: "" },
    180: { text: "S", cls: "cardinal" },
    225: { text: "SW", cls: "" },
    270: { text: "W", cls: "cardinal" },
    315: { text: "NW", cls: "" },
  };

  let html = "";
  for (let cycle = 0; cycle < 3; cycle++) {
    for (let deg = 0; deg < 360; deg += 15) {
      const info = labels[deg];
      const text = info ? info.text : "·";
      const cls = info ? info.cls : "";
      html += `<span class="compass-mark ${cls}">${text}</span>`;
    }
  }
  strip.innerHTML = html;
}

function updateCompass(headingDeg) {
  const strip = $("compass-strip");
  if (!strip) return;
  // Each 15° = 40px -> 360° = 960px. Center of track is 140px.
  // Use middle cycle (offset 960px) so it never runs out of edge.
  const pxPerDeg = 960 / 360;
  const h = ((headingDeg % 360) + 360) % 360;
  const targetCenterPx = 960 + h * pxPerDeg + 20; // +20 to center first 40px mark
  const translateX = 140 - targetCenterPx;
  strip.style.transform = `translate3d(${translateX}px, 0, 0)`;
}

// ==================== VIEWER MANAGEMENT ====================
function ensureViewer() {
  if (viewer) return viewer;
  initCompassStrip();
  viewer = new PanoViewer($("pano-mount"), {
    mode: currentMode,
    onCameraChange: ({ heading }) => updateCompass(heading),
    onLoadProgress: ({ loading, label }) => {
      const el = $("pano-loader");
      if (loading) {
        $("pano-loader-text").textContent = label || "Loading panorama...";
        el.classList.remove("hidden");
      } else {
        el.classList.add("hidden");
      }
    },
    onStepMove: async (nextPanoid, moveHeading) => {
      if (currentMode !== "Moving") return;
      try {
        const res = await fetch(`/api/pano-step?panoid=${encodeURIComponent(nextPanoid)}`);
        if (!res.ok) return;
        const stepPano = await res.json();
        stepPano.heading = moveHeading;
        stepPano.pitch = viewer.pitch;
        stepPano.fov = viewer.fov;
        currentPanoData = stepPano;
        viewer.loadPanorama(stepPano, { keepCamera: true });
      } catch {
        showToast("Could not step to adjacent panorama.");
      }
    },
    onError: (msg) => {
      showToast(msg || "Error loading panorama tiles", 4000);
    },
  });
  return viewer;
}

function setLeaderboardUnlocked(unlocked) {
  const btn = $("btn-view-results");
  if (!btn) return;
  btn.disabled = !unlocked;
  btn.classList.toggle("hidden", !unlocked);
}

function applyMapSizePrefs() {
  const panel = $("guess-map-panel");
  if (!panel) return;
  panel.classList.remove("map-size-1", "map-size-2", "map-size-3");
  panel.classList.add(`map-size-${mapSizeLevel}`);
  panel.classList.toggle("pinned", mapPinned);

  const growBtn = $("btn-map-grow");
  const shrinkBtn = $("btn-map-shrink");
  const pinBtn = $("btn-map-pin");
  if (growBtn) growBtn.disabled = mapSizeLevel >= 3;
  if (shrinkBtn) shrinkBtn.disabled = mapSizeLevel <= 1;
  if (pinBtn) pinBtn.classList.toggle("active", mapPinned);

  scheduleGuessMapResize();
}

function setMapSizeLevel(level) {
  mapSizeLevel = Math.max(1, Math.min(3, level));
  localStorage.setItem("bv_map_size_level", String(mapSizeLevel));
  applyMapSizePrefs();
}

function scheduleGuessMapResize() {
  if (!guessMap) return;
  setTimeout(() => guessMap && guessMap.invalidateSize(), 60);
  setTimeout(() => guessMap && guessMap.invalidateSize(), 240);
}

function setHudHidden(hidden) {
  hudHidden = hidden;
  document.querySelectorAll(".hud-element").forEach((el) => {
    if (hidden) {
      el.dataset.wasHidden = el.classList.contains("hidden") ? "1" : "0";
      el.classList.add("hidden");
    } else if (el.dataset.wasHidden !== "1") {
      el.classList.remove("hidden");
    }
  });
  if (!hidden) {
    const unlocked = activeChallenge
      ? Boolean(chalCompletedRunId)
      : Boolean(currentGuessingEnabled && currentViewGuessId);
    setLeaderboardUnlocked(unlocked);
  }
  $("btn-show-hud").classList.toggle("hidden", !hidden);
}

function showPage(name) {
  $("view-home").classList.toggle("hidden", name !== "home");
  $("view-create").classList.toggle("hidden", name !== "create");
  $("view-pano").classList.toggle("hidden", name !== "pano");

  if (name !== "pano") {
    stopChallengeTimer();
    setHudHidden(false);
  }
}

function buildGoogleMapsPanoUrl({ panoid, actualLat, actualLng, heading = 0, pitch = 0 }) {
  if (!panoid) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${actualLat},${actualLng}`)}`;
  }
  const params = new URLSearchParams({
    api: "1",
    map_action: "pano",
    viewpoint: `${actualLat},${actualLng}`,
  });
  params.set("pano", panoid);
  if (Number.isFinite(heading)) params.set("heading", String(Math.round(heading * 10) / 10));
  if (Number.isFinite(pitch)) params.set("pitch", String(Math.round(pitch * 10) / 10));
  return `https://www.google.com/maps/@?${params.toString()}`;
}

function openStandalonePano(
  pano,
  {
    mode = "NM",
    showCompass = true,
    guessingEnabled = false,
    viewId = null,
    originalUrl = null,
    authorUpload = null,
    framingCustomNmpz = false,
  } = {}
) {
  const isFlat = pano && pano.mediaType === "upload_flat";
  activeChallenge = null;
  currentMode = isFlat ? "NMPZ" : mode;
  currentShowCompass = isFlat ? false : showCompass;
  currentGuessingEnabled = Boolean(guessingEnabled && viewId);
  currentViewId = viewId;
  isRecipientView = Boolean(viewId);
  currentViewGuessId = viewId ? localStorage.getItem(`bv_guess_${viewId}`) : null;
  currentPanoData = pano;
  currentOriginalUrl = originalUrl;
  currentAuthorUpload = authorUpload;
  roundSubmitted = false;

  showPage("pano");
  setHudHidden(false);

  $("chal-hud").classList.add("hidden");
  $("round-result-overlay").classList.add("hidden");
  $("summary-overlay").classList.add("hidden");
  $("blind-results-overlay").classList.add("hidden");
  $("share-modal-overlay").classList.add("hidden");
  $("standalone-share-group").classList.remove("hidden");
  $("compass-wrap").classList.toggle("hidden", !currentShowCompass);
  $("framing-banner").classList.toggle("hidden", !framingCustomNmpz || isFlat);
  $("hud-mode-badge").textContent = isFlat
    ? "NMPZ · PHOTO"
    : framingCustomNmpz
      ? "CUSTOM NMPZ · FRAMING"
      : currentMode.toUpperCase();

  const shareBtn = $("btn-share-current");
  if (isRecipientView) {
    shareBtn.textContent = "🔁 Reshare Location";
    shareBtn.title = "Reshare this location with the original author's presets";
  } else {
    shareBtn.textContent = "🔗 Share Blind Link";
    shareBtn.title = "Configure rules and share a blind link";
  }

  // Built-in guessing map for guessing-enabled BlindView links
  if (currentGuessingEnabled) {
    $("guess-name-row").classList.remove("hidden");
    const savedName = localStorage.getItem("bv_player_name") || "";
    $("guess-name-input").value = savedName;

    if (currentViewGuessId) {
      $("guess-map-panel").classList.add("hidden");
      setLeaderboardUnlocked(true);
    } else {
      $("guess-map-panel").classList.remove("hidden");
      setLeaderboardUnlocked(false);
      applyMapSizePrefs();
      initGuessMap();
      resetGuessMapForRound();
    }
  } else {
    $("guess-map-panel").classList.add("hidden");
    $("guess-name-row").classList.add("hidden");
    setLeaderboardUnlocked(false);
  }

  const v = ensureViewer();
  // When author is framing a Custom NMPZ shot before sharing, allow pan & zoom ("NM")
  v.setMode(framingCustomNmpz ? "NM" : mode);
  v.resize();
  v.loadPanorama(pano);
}

// ==================== ROUTING ====================
function navigate(path, push = true) {
  if (push && window.location.pathname !== path) {
    window.history.pushState({}, "", path);
  }
  handleRoute(path);
}

async function handleRoute(path) {
  if (path === "/create") {
    showPage("create");
    return;
  }

  if (path.startsWith("/v/")) {
    const viewId = path.slice(3).replace(/\/+$/, "");
    if (!viewId) return navigate("/", false);
    try {
      const res = await fetch(`/api/view/${encodeURIComponent(viewId)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Shared view not found");
      openStandalonePano(data.pano, {
        mode: data.mode,
        showCompass: data.showCompass,
        guessingEnabled: data.guessingEnabled,
        viewId: data.id,
      });
    } catch (err) {
      showPage("home");
      showError("home-error", err.message);
    }
    return;
  }

  if (path.startsWith("/c/")) {
    const chalId = path.slice(3).replace(/\/+$/, "");
    if (!chalId) return navigate("/", false);
    await startChallenge(chalId);
    return;
  }

  showPage("home");
}

window.addEventListener("popstate", () => handleRoute(window.location.pathname));

// ==================== CHALLENGE MODE ====================
function createPinIcon(cls) {
  return L.divIcon({
    className: "",
    html: `<div class="bv-pin ${cls}"></div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });
}

function addBaseTiles(map) {
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  }).addTo(map);
}

function initGuessMap() {
  if (guessMap) {
    guessMap.invalidateSize();
    return;
  }
  guessMap = L.map("guess-map", {
    center: [20, 0],
    zoom: 1,
    worldCopyJump: true,
    zoomControl: true,
  });
  addBaseTiles(guessMap);

  guessMap.on("click", (e) => {
    if (roundSubmitted) return;
    guessCoords = { lat: e.latlng.lat, lng: e.latlng.lng };
    if (guessMarker) {
      guessMarker.setLatLng(e.latlng);
    } else {
      guessMarker = L.marker(e.latlng, { icon: createPinIcon("bv-pin-guess") }).addTo(guessMap);
    }
    const btn = $("btn-submit-guess");
    btn.disabled = false;
    btn.textContent = "GUESS (Space)";
  });
}

function resetGuessMapForRound() {
  guessCoords = null;
  if (guessMarker && guessMap) {
    guessMap.removeLayer(guessMarker);
    guessMarker = null;
  }
  if (guessMap) {
    guessMap.setView([20, 0], 1);
    setTimeout(() => guessMap.invalidateSize(), 120);
  }
  const btn = $("btn-submit-guess");
  btn.disabled = true;
  btn.textContent = "Place your pin on the map";
}

function stopChallengeTimer() {
  if (chalTimerInterval) {
    clearInterval(chalTimerInterval);
    chalTimerInterval = null;
  }
}

function startChallengeTimer(seconds) {
  stopChallengeTimer();
  const box = $("hud-timer-box");
  const val = $("hud-chal-timer");
  if (!seconds || seconds <= 0) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  chalTimeRemaining = seconds;
  val.textContent = formatTimer(chalTimeRemaining);
  val.classList.remove("timer-low");

  chalTimerInterval = setInterval(() => {
    chalTimeRemaining -= 1;
    val.textContent = formatTimer(chalTimeRemaining);
    val.classList.toggle("timer-low", chalTimeRemaining <= 10);
    if (chalTimeRemaining <= 0) {
      stopChallengeTimer();
      if (!roundSubmitted) {
        submitGuess(true);
      }
    }
  }, 1000);
}

async function startChallenge(chalId) {
  try {
    const res = await fetch(`/api/challenges/${encodeURIComponent(chalId)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Challenge not found");

    activeChallenge = data;
    chalRoundIdx = 0;
    chalResults = [];
    chalCompletedRunId = null;
    currentMode = data.mode;
    currentShowCompass = data.showCompass;

    showPage("pano");
    setHudHidden(false);

    $("chal-hud").classList.remove("hidden");
    $("guess-map-panel").classList.remove("hidden");
    $("guess-name-row").classList.remove("hidden");
    $("guess-name-input").value = localStorage.getItem("bv_player_name") || "";
    $("standalone-share-group").classList.remove("hidden");
    const shareBtn = $("btn-share-current");
    shareBtn.textContent = "🔁 Reshare Challenge";
    shareBtn.title = "Reshare this challenge with the original author's locked presets";
    setLeaderboardUnlocked(false);
    applyMapSizePrefs();
    $("round-result-overlay").classList.add("hidden");
    $("summary-overlay").classList.add("hidden");
    $("blind-results-overlay").classList.add("hidden");
    $("share-modal-overlay").classList.add("hidden");
    $("framing-banner").classList.add("hidden");
    $("compass-wrap").classList.toggle("hidden", !data.showCompass);

    $("hud-chal-title").textContent = data.title;
    $("hud-mode-badge").textContent = data.mode.toUpperCase();
    $("hud-chal-score").textContent = "0";

    const v = ensureViewer();
    v.setMode(data.mode);
    v.resize();

    initGuessMap();
    loadChallengeRound(0);
  } catch (err) {
    showPage("home");
    showError("home-error", err.message);
  }
}

function loadChallengeRound(idx) {
  roundSubmitted = false;
  chalRoundIdx = idx;
  const roundPano = activeChallenge.rounds[idx];
  currentPanoData = roundPano;

  $("round-result-overlay").classList.add("hidden");
  $("hud-chal-round").textContent = `${idx + 1} / ${activeChallenge.roundCount}`;
  // Hide compass on flat NMPZ uploaded rounds
  const isFlat = roundPano.mediaType === "upload_flat";
  $("compass-wrap").classList.toggle("hidden", isFlat || !activeChallenge.showCompass);
  // Show optional player name input on Round 1; remember it for the rest of the challenge
  $("guess-name-row").classList.toggle("hidden", idx !== 0);

  resetGuessMapForRound();
  viewer.loadPanorama(roundPano);
  startChallengeTimer(activeChallenge.timeLimit);
}

async function submitBlindViewGuess() {
  if (roundSubmitted || !currentViewId || !guessCoords) return;
  roundSubmitted = true;

  const playerName = ($("guess-name-input").value || "").trim();
  if (playerName) {
    localStorage.setItem("bv_player_name", playerName);
  }

  try {
    const res = await fetch(`/api/view/${encodeURIComponent(currentViewId)}/guess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: playerName,
        lat: guessCoords.lat,
        lng: guessCoords.lng,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not submit guess.");

    currentViewGuessId = data.myGuess.id;
    localStorage.setItem(`bv_guess_${currentViewId}`, currentViewGuessId);
    $("guess-map-panel").classList.add("hidden");
    setLeaderboardUnlocked(true);

    showBlindViewResults(data);
  } catch (err) {
    roundSubmitted = false;
    showToast(err.message);
  }
}

async function openSavedBlindViewResults() {
  if (!currentGuessingEnabled || !currentViewId || !currentViewGuessId) {
    setLeaderboardUnlocked(false);
    return;
  }
  try {
    const res = await fetch(
      `/api/view/${encodeURIComponent(currentViewId)}/results?guessId=${encodeURIComponent(currentViewGuessId)}`
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not load results.");
    showBlindViewResults(data);
  } catch (err) {
    showToast(err.message);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showBlindViewResults(data) {
  const { actualLat, actualLng, panoid, heading, pitch, myGuess, allGuesses } = data;
  $("blind-results-overlay").classList.remove("hidden");
  $("bv-res-label").textContent = `${myGuess.name.toUpperCase()} — GUESS RESULT`;
  $("bv-res-score").textContent = myGuess.score.toLocaleString();
  $("bv-res-distance").textContent = `Your guess was ${formatDistance(myGuess.distanceKm)} from the actual location.`;
  $("bv-res-count").textContent = `${allGuesses.length} ${allGuesses.length === 1 ? "player" : "players"}`;
  $("bv-gmaps-link").href = buildGoogleMapsPanoUrl({
    panoid: panoid || currentPanoData?.panoid,
    actualLat,
    actualLng,
    heading,
    pitch,
  });

  // Render leaderboard table
  $("bv-leaderboard-list").innerHTML = allGuesses
    .map((g, idx) => {
      const isMe = g.id === myGuess.id;
      return `
        <div class="lb-row ${isMe ? "is-me" : ""}">
          <span class="lb-rank">#${idx + 1}</span>
          <span class="lb-name">
            ${escapeHtml(g.name)}
            ${isMe ? '<span class="lb-you-tag">You</span>' : ""}
          </span>
          <span class="lb-dist">${formatDistance(g.distanceKm)}</span>
          <span class="lb-score">${g.score.toLocaleString()} pts</span>
        </div>`;
    })
    .join("");

  // Render map with actual location + user's guess + everyone else's guesses
  if (blindResultsMap) {
    blindResultsMap.remove();
    blindResultsMap = null;
  }
  blindResultsMap = L.map("blind-results-map", { worldCopyJump: true });
  addBaseTiles(blindResultsMap);

  const actualPt = [actualLat, actualLng];
  const boundsPts = [actualPt];

  // Other players first (underneath)
  for (const g of allGuesses) {
    if (g.id === myGuess.id) continue;
    const pt = [g.lat, g.lng];
    boundsPts.push(pt);
    L.polyline([pt, actualPt], {
      color: "#a78bfa",
      weight: 2,
      opacity: 0.55,
      dashArray: "5 5",
    }).addTo(blindResultsMap);
    L.marker(pt, { icon: createPinIcon("bv-pin-other") })
      .bindTooltip(`${escapeHtml(g.name)} · ${formatDistance(g.distanceKm)} (${g.score.toLocaleString()} pts)`, {
        direction: "top",
      })
      .addTo(blindResultsMap);
  }

  // Current user's guess on top
  const myPt = [myGuess.lat, myGuess.lng];
  boundsPts.push(myPt);
  L.polyline([myPt, actualPt], {
    color: "#38bdf8",
    weight: 3,
    dashArray: "7 7",
  }).addTo(blindResultsMap);
  L.marker(myPt, { icon: createPinIcon("bv-pin-guess") })
    .bindTooltip(`${escapeHtml(myGuess.name)} (You) · ${formatDistance(myGuess.distanceKm)}`, {
      direction: "top",
    })
    .addTo(blindResultsMap);

  // Actual location marker on very top
  L.marker(actualPt, { icon: createPinIcon("bv-pin-actual"), zIndexOffset: 500 })
    .bindTooltip("Actual Location", { direction: "top" })
    .addTo(blindResultsMap);

  blindResultsMap.fitBounds(L.latLngBounds(boundsPts), { padding: [55, 55], maxZoom: 12 });
  setTimeout(() => blindResultsMap.invalidateSize(), 80);
}

async function submitGuess(timedOut = false) {
  if (!activeChallenge && currentGuessingEnabled && currentViewId) {
    return submitBlindViewGuess();
  }
  if (roundSubmitted || !activeChallenge) return;
  if (!timedOut && !guessCoords) return;
  roundSubmitted = true;
  stopChallengeTimer();

  const enteredName = ($("guess-name-input").value || "").trim();
  if (enteredName) {
    localStorage.setItem("bv_player_name", enteredName);
  }

  const payload = {
    roundIndex: chalRoundIdx,
    timedOut: timedOut && !guessCoords,
    lat: guessCoords ? guessCoords.lat : null,
    lng: guessCoords ? guessCoords.lng : null,
  };

  try {
    const res = await fetch(`/api/challenges/${encodeURIComponent(activeChallenge.id)}/guess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || "Failed to score guess");

    chalResults.push(result);
    const totalScore = chalResults.reduce((s, r) => s + r.score, 0);
    $("hud-chal-score").textContent = totalScore.toLocaleString();

    showRoundResult(result);
  } catch (err) {
    roundSubmitted = false;
    showToast(err.message);
  }
}

function showRoundResult(res) {
  $("round-result-overlay").classList.remove("hidden");
  $("res-round-label").textContent = `ROUND ${res.roundIndex + 1} OF ${activeChallenge.roundCount}`;
  $("res-score").textContent = res.score.toLocaleString();
  $("res-score-bar").style.width = `${Math.round((res.score / 5000) * 100)}%`;

  if (res.timedOut) {
    $("res-distance").textContent = "Time expired — no pin placed.";
  } else {
    $("res-distance").textContent = `Your guess was ${formatDistance(res.distanceKm)} from the actual location.`;
  }

  const isLast = chalRoundIdx >= activeChallenge.roundCount - 1;
  $("btn-next-round").textContent = isLast ? "View Final Summary →" : "Next Round →";
  $("res-gmaps-link").href = buildGoogleMapsPanoUrl({
    panoid: res.panoid,
    actualLat: res.actualLat,
    actualLng: res.actualLng,
    heading: res.heading,
    pitch: res.pitch,
  });

  // Render result map
  if (resultMap) {
    resultMap.remove();
    resultMap = null;
  }
  resultMap = L.map("result-map", { worldCopyJump: true });
  addBaseTiles(resultMap);

  const actualPt = [res.actualLat, res.actualLng];
  L.marker(actualPt, { icon: createPinIcon("bv-pin-actual") })
    .bindTooltip("Actual Location", { direction: "top" })
    .addTo(resultMap);

  if (!res.timedOut && res.guessLat != null) {
    const guessPt = [res.guessLat, res.guessLng];
    L.marker(guessPt, { icon: createPinIcon("bv-pin-guess") })
      .bindTooltip("Your Guess", { direction: "top" })
      .addTo(resultMap);

    L.polyline([guessPt, actualPt], {
      color: "#38bdf8",
      weight: 3,
      dashArray: "7 7",
    }).addTo(resultMap);

    resultMap.fitBounds(L.latLngBounds([guessPt, actualPt]), { padding: [55, 55], maxZoom: 12 });
  } else {
    resultMap.setView(actualPt, 6);
  }
  setTimeout(() => resultMap.invalidateSize(), 80);
}

function renderChallengeLeaderboard(myRunId, leaderboard) {
  $("sum-lb-count").textContent = `${leaderboard.length} ${leaderboard.length === 1 ? "player" : "players"}`;
  $("sum-leaderboard-list").innerHTML = leaderboard
    .map((run, idx) => {
      const isMe = run.id === myRunId;
      return `
        <div class="lb-row ${isMe ? "is-me" : ""}">
          <span class="lb-rank">#${idx + 1}</span>
          <span class="lb-name">
            ${escapeHtml(run.name)}
            ${isMe ? '<span class="lb-you-tag">You</span>' : ""}
          </span>
          <span class="lb-dist">${formatDistance(run.totalDistanceKm)} total</span>
          <span class="lb-score">${run.totalScore.toLocaleString()} pts</span>
        </div>`;
    })
    .join("");
}

async function showChallengeSummary() {
  $("round-result-overlay").classList.add("hidden");
  $("summary-overlay").classList.remove("hidden");

  const total = chalResults.reduce((s, r) => s + r.score, 0);
  const maxTotal = activeChallenge.roundCount * 5000;

  $("sum-title").textContent = `${activeChallenge.title.toUpperCase()} · ${activeChallenge.mode.toUpperCase()}`;
  $("sum-total-score").textContent = total.toLocaleString();
  $("sum-max-score").textContent = `/ ${maxTotal.toLocaleString()} pts`;

  const list = $("summary-rounds-list");
  list.innerHTML = chalResults
    .map(
      (r) => `
      <div class="summary-round-chip">
        <span class="r-num">Round ${r.roundIndex + 1}</span>
        <span class="r-pts">${r.score.toLocaleString()} pts</span>
        <span class="r-dist">${r.timedOut ? "Timed out" : formatDistance(r.distanceKm)}</span>
        <a class="r-gmaps-link" href="${buildGoogleMapsPanoUrl(r)}" target="_blank" rel="noopener noreferrer">Google Maps ↗</a>
      </div>`
    )
    .join("");

  // Record completed run on server & fetch shared Challenge Leaderboard
  let leaderboard = [];
  let myRunId = chalCompletedRunId;
  try {
    if (!chalCompletedRunId) {
      const playerName = (localStorage.getItem("bv_player_name") || "").trim();
      const res = await fetch(`/api/challenges/${encodeURIComponent(activeChallenge.id)}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: playerName,
          rounds: chalResults.map((r) => ({
            roundIndex: r.roundIndex,
            timedOut: r.timedOut,
            guessLat: r.guessLat ?? null,
            guessLng: r.guessLng ?? null,
          })),
        }),
      });
      const data = await res.json();
      if (res.ok && data.myRun) {
        chalCompletedRunId = data.myRun.id;
        myRunId = data.myRun.id;
        leaderboard = data.leaderboard || [];
        setLeaderboardUnlocked(true);
      }
    } else {
      const res = await fetch(
        `/api/challenges/${encodeURIComponent(activeChallenge.id)}/leaderboard?runId=${encodeURIComponent(chalCompletedRunId)}`
      );
      const data = await res.json();
      if (res.ok && data.leaderboard) {
        leaderboard = data.leaderboard;
      }
    }
  } catch {
    // Non-fatal; summary still renders
  }

  renderChallengeLeaderboard(myRunId, leaderboard);

  if (summaryMap) {
    summaryMap.remove();
    summaryMap = null;
  }
  summaryMap = L.map("summary-map", { worldCopyJump: true });
  addBaseTiles(summaryMap);

  const boundsPts = [];

  // Plot other players' guesses from the leaderboard underneath
  for (const run of leaderboard) {
    if (run.id === myRunId || !Array.isArray(run.rounds)) continue;
    for (const rr of run.rounds) {
      if (rr.timedOut || rr.guessLat == null || rr.guessLng == null) continue;
      const target = chalResults[rr.roundIndex];
      if (!target) continue;
      const pt = [rr.guessLat, rr.guessLng];
      const actualPt = [target.actualLat, target.actualLng];
      boundsPts.push(pt);
      L.polyline([pt, actualPt], {
        color: "#a78bfa",
        weight: 1.8,
        opacity: 0.45,
        dashArray: "5 5",
      }).addTo(summaryMap);
      L.marker(pt, { icon: createPinIcon("bv-pin-other") })
        .bindTooltip(
          `${escapeHtml(run.name)} · R${rr.roundIndex + 1} (${formatDistance(rr.distanceKm)}, ${rr.score.toLocaleString()} pts)`,
          { direction: "top" }
        )
        .addTo(summaryMap);
    }
  }

  // Plot current player's guesses & actual locations on top
  for (const r of chalResults) {
    const actualPt = [r.actualLat, r.actualLng];
    boundsPts.push(actualPt);

    if (!r.timedOut && r.guessLat != null) {
      const guessPt = [r.guessLat, r.guessLng];
      boundsPts.push(guessPt);
      L.polyline([guessPt, actualPt], { color: "#38bdf8", weight: 2.5, dashArray: "6 6" }).addTo(summaryMap);
      L.marker(guessPt, { icon: createPinIcon("bv-pin-guess") })
        .bindTooltip(`R${r.roundIndex + 1} Your Guess (${formatDistance(r.distanceKm)})`, { direction: "top" })
        .addTo(summaryMap);
    }

    L.marker(actualPt, { icon: createPinIcon("bv-pin-actual"), zIndexOffset: 500 })
      .bindTooltip(`R${r.roundIndex + 1} Actual`, { direction: "top" })
      .addTo(summaryMap);
  }

  if (boundsPts.length > 0) {
    summaryMap.fitBounds(L.latLngBounds(boundsPts), { padding: [45, 45], maxZoom: 10 });
  } else {
    summaryMap.setView([20, 0], 2);
  }
  setTimeout(() => summaryMap.invalidateSize(), 80);
}

// ==================== EVENT WIRING ====================
function bindPillGroup(groupId, onChange) {
  const group = $(groupId);
  group.querySelectorAll(".pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      group.querySelectorAll(".pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      if (onChange) onChange(btn.dataset.mode);
    });
  });
}

function setActivePillMode(groupId, mode) {
  const group = $(groupId);
  if (!group) return;
  group.querySelectorAll(".pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
}

function getActivePillMode(groupId) {
  const active = $(groupId).querySelector(".pill.active");
  return active ? active.dataset.mode : "NM";
}

function updateModalModeDesc(mode) {
  const el = $("modal-mode-desc");
  if (el) el.textContent = MODE_DESCRIPTIONS[mode] || "";
}

function openShareModal() {
  if (!viewer || !currentPanoData) return;

  const isChalReshare = Boolean(activeChallenge);
  const locked = isChalReshare || isRecipientView;
  const modeToShow = isChalReshare ? activeChallenge.mode : currentMode;
  const compassToShow = isChalReshare ? activeChallenge.showCompass : currentShowCompass;

  setActivePillMode("modal-mode-pills", modeToShow);
  updateModalModeDesc(modeToShow);
  $("modal-compass-toggle").checked = compassToShow;
  $("modal-guess-toggle").checked = isChalReshare
    ? true
    : isRecipientView
      ? currentGuessingEnabled
      : currentGuessingEnabled || $("home-guess-toggle").checked;
  showError("modal-share-error", "");

  $("modal-guess-toggle-wrap").classList.toggle("hidden", isChalReshare);
  $("modal-chal-meta").classList.toggle("hidden", !isChalReshare);

  if (isChalReshare) {
    $("share-modal-title").textContent = "Reshare Challenge";
    $("share-modal-sub").textContent = "Original author's challenge presets are locked and cannot be modified.";
    $("modal-chal-rounds").textContent = `${activeChallenge.roundCount} ${activeChallenge.roundCount === 1 ? "round" : "rounds"}`;
    $("modal-chal-timer").textContent = activeChallenge.timeLimit > 0 ? `${activeChallenge.timeLimit}s` : "No Limit";
  } else if (isRecipientView) {
    $("share-modal-title").textContent = "Reshare Location";
    $("share-modal-sub").textContent = "Original author's presets are locked and cannot be modified.";
  } else {
    $("share-modal-title").textContent = "Share Blind Link";
    $("share-modal-sub").textContent = "Choose the rules and settings for anyone opening this link.";
  }

  $("modal-mode-pills").querySelectorAll(".pill").forEach((b) => {
    b.disabled = locked;
  });
  $("modal-compass-toggle").disabled = locked;
  $("modal-guess-toggle").disabled = locked;
  $("modal-compass-toggle").closest(".toggle-label")?.classList.toggle("is-locked", locked);
  $("modal-guess-toggle").closest(".toggle-label")?.classList.toggle("is-locked", locked);

  if (isChalReshare) {
    const shareUrl = `${window.location.origin}/c/${activeChallenge.id}`;
    $("btn-confirm-share-modal").textContent = "Copy Challenge Link";
    $("modal-share-url").value = shareUrl;
    $("modal-share-result").classList.remove("hidden");
    $("btn-open-modal-share").classList.add("hidden");
  } else if (isRecipientView) {
    const shareUrl = `${window.location.origin}/v/${currentViewId}`;
    $("btn-confirm-share-modal").textContent = "Copy Reshare Link";
    $("modal-share-url").value = shareUrl;
    $("modal-share-result").classList.remove("hidden");
    $("btn-open-modal-share").classList.add("hidden");
  } else {
    $("btn-confirm-share-modal").textContent = "Create & Copy Blind Link";
    $("modal-share-result").classList.add("hidden");
    $("btn-open-modal-share").classList.remove("hidden");
  }

  $("share-modal-overlay").classList.remove("hidden");
}

function closeShareModal() {
  $("share-modal-overlay").classList.add("hidden");
}

function updateNmpzReadout(cam) {
  const el = $("nmpz-preview-readout");
  if (!el || !cam) return;
  el.textContent = `H: ${Math.round(cam.heading)}° · P: ${Math.round(cam.pitch)}° · FOV: ${Math.round(cam.fov)}°`;
}

function closeNmpzPreviewModal() {
  $("nmpz-preview-overlay").classList.add("hidden");
  if (nmpzPreviewViewer) {
    nmpzPreviewViewer.destroy();
    nmpzPreviewViewer = null;
  }
  const mount = $("nmpz-preview-mount");
  if (mount) mount.innerHTML = "";
  nmpzPreviewContext = null;
}

function openNmpzPreviewModal(ctx) {
  closeNmpzPreviewModal();
  nmpzPreviewContext = ctx;
  showError("nmpz-preview-error", "");
  $("nmpz-preview-overlay").classList.remove("hidden");

  nmpzPreviewViewer = new PanoViewer($("nmpz-preview-mount"), {
    mode: "NM",
    onCameraChange: (cam) => updateNmpzReadout(cam),
    onLoadProgress: ({ loading }) => {
      $("nmpz-preview-loader").classList.toggle("hidden", !loading);
    },
    onError: (msg) => showError("nmpz-preview-error", msg),
  });
  nmpzPreviewViewer.resize();
  nmpzPreviewViewer.loadPanorama(ctx.pano);
  updateNmpzReadout(nmpzPreviewViewer.getCamera());
}

// ==================== UPLOAD PHOTOSPHERE / JPEG & LOCATION PICKER ====================
function readImageDimensions(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const dims = { width: img.naturalWidth || 0, height: img.naturalHeight || 0 };
      URL.revokeObjectURL(url);
      resolve(dims);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ width: 0, height: 0 });
    };
    img.src = url;
  });
}

async function uploadImageFile(file) {
  const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
  if (!allowed.includes((file.type || "").toLowerCase())) {
    throw new Error("Please upload a JPEG, PNG, or WebP image.");
  }
  if (file.size > 25 * 1024 * 1024) {
    throw new Error("Image is too large (max 25 MB).");
  }
  const dims = await readImageDimensions(file);
  const res = await fetch("/api/upload", {
    method: "POST",
    headers: {
      "Content-Type": file.type || "image/jpeg",
      "X-Image-Width": String(dims.width || 0),
      "X-Image-Height": String(dims.height || 0),
    },
    body: file,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Failed to upload image.");
  return {
    uploadId: data.uploadId,
    mediaUrl: data.mediaUrl,
    isPanorama: Boolean(data.isPanorama),
    gpanoDetected: Boolean(data.gpanoDetected),
    mediaType: data.mediaType,
    origWidth: data.width || dims.width || null,
    origHeight: data.height || dims.height || null,
    name: file.name || "uploaded.jpg",
  };
}

function updateUploadDetectBadge(isPano) {
  const badge = $("upload-loc-badge");
  if (!badge) return;
  badge.textContent = isPano ? "Detected: 360° Photosphere" : "Detected: Regular Photo (Locked NMPZ)";
  badge.classList.toggle("is-flat", !isPano);
}

function closeUploadLocModal() {
  $("upload-loc-overlay").classList.add("hidden");
  uploadLocPending = null;
  uploadLocCallback = null;
  uploadLocCoords = null;
  if (uploadLocMarker && uploadLocMap) {
    uploadLocMap.removeLayer(uploadLocMarker);
    uploadLocMarker = null;
  }
}

function openUploadLocModal(uploadMeta, onConfirmed, existingCoords = null) {
  uploadLocPending = { ...uploadMeta };
  uploadLocCallback = onConfirmed;
  uploadLocCoords = existingCoords ? { ...existingCoords } : null;

  $("upload-loc-thumb").src = uploadMeta.mediaUrl;
  $("upload-loc-filename").textContent = uploadMeta.name || "photo.jpg";
  $("upload-is-pano-toggle").checked = Boolean(uploadMeta.isPanorama);
  updateUploadDetectBadge(Boolean(uploadMeta.isPanorama));
  showError("upload-loc-error", "");

  const confirmBtn = $("btn-confirm-upload-loc");
  if (uploadLocCoords) {
    confirmBtn.disabled = false;
    $("upload-loc-coords").textContent = `Pinned: ${uploadLocCoords.lat.toFixed(5)}, ${uploadLocCoords.lng.toFixed(5)}`;
  } else {
    confirmBtn.disabled = true;
    $("upload-loc-coords").textContent = "Click anywhere on the map to drop the target pin";
  }

  $("upload-loc-overlay").classList.remove("hidden");

  if (!uploadLocMap) {
    uploadLocMap = L.map("upload-loc-map", { center: [20, 0], zoom: 2, worldCopyJump: true });
    addBaseTiles(uploadLocMap);
    uploadLocMap.on("click", (e) => {
      uploadLocCoords = { lat: e.latlng.lat, lng: e.latlng.lng };
      if (uploadLocMarker) {
        uploadLocMarker.setLatLng(e.latlng);
      } else {
        uploadLocMarker = L.marker(e.latlng, { icon: createPinIcon("bv-pin-actual") }).addTo(uploadLocMap);
      }
      $("btn-confirm-upload-loc").disabled = false;
      $("upload-loc-coords").textContent = `Pinned: ${uploadLocCoords.lat.toFixed(5)}, ${uploadLocCoords.lng.toFixed(5)}`;
    });
  }

  if (uploadLocMarker) {
    uploadLocMap.removeLayer(uploadLocMarker);
    uploadLocMarker = null;
  }
  if (uploadLocCoords) {
    uploadLocMarker = L.marker([uploadLocCoords.lat, uploadLocCoords.lng], {
      icon: createPinIcon("bv-pin-actual"),
    }).addTo(uploadLocMap);
    uploadLocMap.setView([uploadLocCoords.lat, uploadLocCoords.lng], 10);
  } else {
    uploadLocMap.setView([20, 0], 2);
  }
  setTimeout(() => uploadLocMap && uploadLocMap.invalidateSize(), 100);
}

function syncHomeModeControlsForUpload() {
  const pills = $("home-mode-pills").querySelectorAll(".pill");
  const compassToggle = $("home-compass-toggle");

  if (homeSourceTab !== "upload" || !homeUploadedItem) {
    pills.forEach((b) => (b.disabled = false));
    compassToggle.disabled = false;
    compassToggle.closest(".toggle-label")?.classList.remove("is-locked");
    return;
  }

  const isFlat = homeUploadedItem.mediaType === "upload_flat";
  if (isFlat) {
    setActivePillMode("home-mode-pills", "NMPZ");
    pills.forEach((b) => {
      b.disabled = b.dataset.mode !== "NMPZ";
    });
    compassToggle.checked = false;
    compassToggle.disabled = true;
    compassToggle.closest(".toggle-label")?.classList.add("is-locked");
  } else {
    // 360° uploaded photosphere supports NM, NMPZ, Custom NMPZ (no street links for Moving)
    if (getActivePillMode("home-mode-pills") === "Moving") {
      setActivePillMode("home-mode-pills", "NM");
    }
    pills.forEach((b) => {
      b.disabled = b.dataset.mode === "Moving";
    });
    compassToggle.disabled = false;
    compassToggle.closest(".toggle-label")?.classList.remove("is-locked");
  }
}

function renderHomeUploadedState() {
  const dropzone = $("home-dropzone");
  const chip = $("home-uploaded-chip");
  if (!homeUploadedItem) {
    dropzone.classList.remove("hidden");
    chip.classList.add("hidden");
    syncHomeModeControlsForUpload();
    return;
  }
  dropzone.classList.add("hidden");
  chip.classList.remove("hidden");
  $("home-uploaded-thumb").src = homeUploadedItem.mediaUrl;
  $("home-uploaded-name").textContent = homeUploadedItem.name;
  const badge = $("home-uploaded-badge");
  const isPano = homeUploadedItem.mediaType === "upload_pano";
  badge.textContent = isPano ? "360° Photosphere" : "Regular Photo · NMPZ";
  badge.classList.toggle("is-flat", !isPano);
  $("home-uploaded-loc").textContent = `Pinned: ${homeUploadedItem.lat.toFixed(4)}, ${homeUploadedItem.lng.toFixed(4)} ✓`;
  syncHomeModeControlsForUpload();
}

function renderChalUploadsList() {
  const list = $("chal-uploads-list");
  if (!chalUploadedRounds.length) {
    list.classList.add("hidden");
    list.innerHTML = "";
    return;
  }
  list.classList.remove("hidden");
  list.innerHTML = chalUploadedRounds
    .map((item, idx) => {
      const isPano = item.mediaType === "upload_pano";
      return `
        <div class="chal-upload-item">
          <img class="uploaded-thumb" src="${item.mediaUrl}" alt="Round preview" />
          <div class="uploaded-meta">
            <div class="uploaded-title-row">
              <span class="uploaded-name">${escapeHtml(item.name)}</span>
              <span class="uploaded-type-badge ${isPano ? "" : "is-flat"}">${isPano ? "360° Photosphere" : "Regular NMPZ"}</span>
            </div>
            <div class="uploaded-loc mono">Pinned: ${item.lat.toFixed(4)}, ${item.lng.toFixed(4)} ✓</div>
          </div>
          <button class="modal-close-btn" type="button" data-remove-chal-upload="${idx}" title="Remove round">✕</button>
        </div>`;
    })
    .join("");

  list.querySelectorAll("[data-remove-chal-upload]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = parseInt(btn.dataset.removeChalUpload, 10);
      chalUploadedRounds.splice(i, 1);
      renderChalUploadsList();
    });
  });
}

function initEvents() {
  // Top nav SPA links
  document.querySelectorAll("[data-nav]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      navigate(el.dataset.nav);
    });
  });

  bindPillGroup("home-mode-pills");
  bindPillGroup("chal-mode-pills");
  bindPillGroup("modal-mode-pills", (mode) => updateModalModeDesc(mode));

  // Home source tabs: Street View Link vs Upload Photosphere / JPEG
  $("home-source-tabs").querySelectorAll(".source-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      homeSourceTab = tab.dataset.source;
      $("home-source-tabs").querySelectorAll(".source-tab").forEach((t) => {
        t.classList.toggle("active", t === tab);
      });
      $("home-source-link").classList.toggle("hidden", homeSourceTab !== "link");
      $("home-source-upload").classList.toggle("hidden", homeSourceTab !== "upload");
      showError("home-error", "");
      syncHomeModeControlsForUpload();
    });
  });

  // Home upload dropzone + file input
  const handleHomeFileSelected = async (file) => {
    if (!file) return;
    showError("home-error", "");
    try {
      showToast("Uploading & checking image...");
      const meta = await uploadImageFile(file);
      openUploadLocModal(meta, (confirmed) => {
        homeUploadedItem = confirmed;
        renderHomeUploadedState();
        showToast(
          confirmed.mediaType === "upload_pano"
            ? "360° photosphere ready & location pinned!"
            : "Photo ready (locked NMPZ) & location pinned!"
        );
      });
    } catch (err) {
      showError("home-error", err.message);
    }
  };

  const dropzone = $("home-dropzone");
  dropzone.addEventListener("click", () => $("home-file-input").click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      $("home-file-input").click();
    }
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleHomeFileSelected(file);
  });
  $("home-file-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) handleHomeFileSelected(file);
  });

  $("btn-home-repick-loc").addEventListener("click", () => {
    if (!homeUploadedItem) return;
    openUploadLocModal(
      homeUploadedItem,
      (confirmed) => {
        homeUploadedItem = confirmed;
        renderHomeUploadedState();
        showToast("Location updated!");
      },
      { lat: homeUploadedItem.lat, lng: homeUploadedItem.lng }
    );
  });

  $("btn-home-clear-upload").addEventListener("click", () => {
    homeUploadedItem = null;
    renderHomeUploadedState();
    $("home-file-input").click();
  });

  // Upload Location Picker Modal events
  $("upload-is-pano-toggle").addEventListener("change", (e) => {
    updateUploadDetectBadge(e.target.checked);
  });
  $("btn-close-upload-loc").addEventListener("click", closeUploadLocModal);
  $("btn-cancel-upload-loc").addEventListener("click", closeUploadLocModal);
  $("upload-loc-overlay").addEventListener("click", (e) => {
    if (e.target === $("upload-loc-overlay")) closeUploadLocModal();
  });
  $("btn-confirm-upload-loc").addEventListener("click", () => {
    if (!uploadLocPending || !uploadLocCoords) return;
    const isPano = $("upload-is-pano-toggle").checked;
    const confirmed = {
      ...uploadLocPending,
      isPanorama: isPano,
      mediaType: isPano ? "upload_pano" : "upload_flat",
      lat: uploadLocCoords.lat,
      lng: uploadLocCoords.lng,
    };
    const cb = uploadLocCallback;
    closeUploadLocModal();
    if (cb) cb(confirmed);
  });

  // Home: Open Blind View (works for Street View Link OR Uploaded Photosphere / JPEG)
  const openUploadedFromHome = async () => {
    if (!homeUploadedItem) {
      showError("home-error", "Upload an image and pin its location first.");
      return;
    }
    const isFlat = homeUploadedItem.mediaType === "upload_flat";
    const mode = isFlat ? "NMPZ" : getActivePillMode("home-mode-pills");
    const showCompass = isFlat ? false : $("home-compass-toggle").checked;
    const guessingEnabled = $("home-guess-toggle").checked;
    showError("home-error", "");

    if (!isFlat && mode === "Custom NMPZ") {
      openStandalonePano(
        {
          mediaType: "upload_pano",
          uploadId: homeUploadedItem.uploadId,
          mediaUrl: homeUploadedItem.mediaUrl,
          heading: 0,
          pitch: 0,
          fov: 75,
        },
        {
          mode: "Custom NMPZ",
          showCompass,
          authorUpload: homeUploadedItem,
          framingCustomNmpz: true,
        }
      );
      return;
    }

    if (guessingEnabled) {
      try {
        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            uploadId: homeUploadedItem.uploadId,
            mediaType: homeUploadedItem.mediaType,
            lat: homeUploadedItem.lat,
            lng: homeUploadedItem.lng,
            origWidth: homeUploadedItem.origWidth,
            origHeight: homeUploadedItem.origHeight,
            mode,
            showCompass,
            guessingEnabled: true,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not create guessable link.");
        navigate(data.sharePath);
      } catch (err) {
        showError("home-error", err.message);
      }
      return;
    }

    openStandalonePano(
      {
        mediaType: homeUploadedItem.mediaType,
        uploadId: homeUploadedItem.uploadId,
        mediaUrl: homeUploadedItem.mediaUrl,
        heading: 0,
        pitch: 0,
        fov: 75,
      },
      {
        mode,
        showCompass,
        authorUpload: homeUploadedItem,
      }
    );
  };

  $("btn-open-upload-blind").addEventListener("click", openUploadedFromHome);

  // Home: Open Blind View
  const openFromHome = async () => {
    const url = $("home-url-input").value.trim();
    const mode = getActivePillMode("home-mode-pills");
    const showCompass = $("home-compass-toggle").checked;
    const guessingEnabled = $("home-guess-toggle").checked;
    showError("home-error", "");

    if (!url) {
      showError("home-error", "Paste a Google Maps Street View URL first.");
      return;
    }

    const btn = $("btn-open-blind");
    btn.disabled = true;
    try {
      if (mode === "Custom NMPZ") {
        // Let the author pan & zoom to frame their Custom NMPZ shot before sharing
        const res = await fetch("/api/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, mode: "Custom NMPZ" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not parse Street View link.");
        openStandalonePano(data.pano, {
          mode: "Custom NMPZ",
          showCompass,
          originalUrl: url,
          framingCustomNmpz: true,
        });
      } else if (guessingEnabled) {
        // Create a real shareable /v/<id> so the guessing map & shared leaderboard work immediately
        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, mode, showCompass, guessingEnabled: true }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not create guessable link.");
        navigate(data.sharePath);
      } else {
        const res = await fetch("/api/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, mode }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not parse Street View link.");
        openStandalonePano(data.pano, { mode, showCompass, originalUrl: url });
      }
    } catch (err) {
      showError("home-error", err.message);
    } finally {
      btn.disabled = false;
    }
  };

  $("btn-open-blind").addEventListener("click", openFromHome);
  $("home-url-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") openFromHome();
  });

  // Home: Create Blind Share Link (supports Street View Link OR Uploaded Photosphere / JPEG)
  $("btn-home-share").addEventListener("click", async () => {
    const mode = getActivePillMode("home-mode-pills");
    const showCompass = $("home-compass-toggle").checked;
    const guessingEnabled = $("home-guess-toggle").checked;
    showError("home-error", "");

    if (homeSourceTab === "upload") {
      if (!homeUploadedItem) {
        showError("home-error", "Upload a photosphere or JPEG and pin its location first.");
        return;
      }
      const isFlat = homeUploadedItem.mediaType === "upload_flat";
      const effectiveMode = isFlat ? "NMPZ" : mode === "Moving" ? "NM" : mode;
      const effectiveCompass = isFlat ? false : showCompass;

      if (!isFlat && effectiveMode === "Custom NMPZ") {
        openNmpzPreviewModal({
          upload: homeUploadedItem,
          pano: {
            mediaType: "upload_pano",
            uploadId: homeUploadedItem.uploadId,
            mediaUrl: homeUploadedItem.mediaUrl,
            heading: 0,
            pitch: 0,
            fov: 75,
          },
          showCompass: effectiveCompass,
          guessingEnabled,
        });
        return;
      }

      const btn = $("btn-home-share");
      btn.disabled = true;
      try {
        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            uploadId: homeUploadedItem.uploadId,
            mediaType: homeUploadedItem.mediaType,
            lat: homeUploadedItem.lat,
            lng: homeUploadedItem.lng,
            origWidth: homeUploadedItem.origWidth,
            origHeight: homeUploadedItem.origHeight,
            mode: effectiveMode,
            showCompass: effectiveCompass,
            guessingEnabled,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not create share link.");
        const fullShareUrl = `${window.location.origin}${data.sharePath}`;
        $("home-share-url").value = fullShareUrl;
        $("home-share-result").classList.remove("hidden");
        $("btn-visit-home-share").onclick = () => navigate(data.sharePath);
        copyText(
          fullShareUrl,
          guessingEnabled ? "Guessable blind link copied!" : "Blind share link copied!"
        );
      } catch (err) {
        showError("home-error", err.message);
      } finally {
        btn.disabled = false;
      }
      return;
    }

    const url = $("home-url-input").value.trim();
    if (!url) {
      showError("home-error", "Paste a Google Maps Street View URL first.");
      return;
    }

    const btn = $("btn-home-share");
    btn.disabled = true;
    try {
      if (mode === "Custom NMPZ") {
        // Open interactive framing preview modal so author can rotate & zoom before locking
        const res = await fetch("/api/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, mode: "Custom NMPZ" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not load panorama preview.");
        openNmpzPreviewModal({
          url,
          pano: data.pano,
          showCompass,
          guessingEnabled,
        });
        return;
      }

      const res = await fetch("/api/share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, mode, showCompass, guessingEnabled }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create share link.");

      const fullShareUrl = `${window.location.origin}${data.sharePath}`;
      $("home-share-url").value = fullShareUrl;
      $("home-share-result").classList.remove("hidden");
      $("btn-visit-home-share").onclick = () => navigate(data.sharePath);
      copyText(
        fullShareUrl,
        guessingEnabled ? "Guessable blind link copied!" : "Blind share link copied!"
      );
    } catch (err) {
      showError("home-error", err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-copy-home-share").addEventListener("click", () => {
    copyText($("home-share-url").value, "Blind share link copied!");
  });

  // Custom NMPZ Framing Preview Modal controls
  $("btn-close-nmpz-preview").addEventListener("click", closeNmpzPreviewModal);
  $("btn-cancel-nmpz-preview").addEventListener("click", closeNmpzPreviewModal);
  $("nmpz-preview-overlay").addEventListener("click", (e) => {
    if (e.target === $("nmpz-preview-overlay")) closeNmpzPreviewModal();
  });
  $("btn-nmpz-zoom-in").addEventListener("click", () => nmpzPreviewViewer && nmpzPreviewViewer.zoomIn());
  $("btn-nmpz-zoom-out").addEventListener("click", () => nmpzPreviewViewer && nmpzPreviewViewer.zoomOut());
  $("btn-nmpz-reset").addEventListener("click", () => nmpzPreviewViewer && nmpzPreviewViewer.resetCamera());

  $("btn-confirm-nmpz-preview").addEventListener("click", async () => {
    if (!nmpzPreviewViewer || !nmpzPreviewContext) return;
    const cam = nmpzPreviewViewer.getCamera();
    const { url, upload, pano, showCompass, guessingEnabled } = nmpzPreviewContext;
    showError("nmpz-preview-error", "");

    const btn = $("btn-confirm-nmpz-preview");
    btn.disabled = true;
    try {
      const bodyPayload = upload
        ? {
            uploadId: upload.uploadId,
            mediaType: upload.mediaType,
            lat: upload.lat,
            lng: upload.lng,
            origWidth: upload.origWidth,
            origHeight: upload.origHeight,
            mode: "Custom NMPZ",
            showCompass,
            guessingEnabled,
            heading: cam.heading,
            pitch: cam.pitch,
            fov: cam.fov,
          }
        : {
            url,
            panoid: pano.panoid,
            mode: "Custom NMPZ",
            showCompass,
            guessingEnabled,
            heading: cam.heading,
            pitch: cam.pitch,
            fov: cam.fov,
          };
      const res = await fetch("/api/share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create Custom NMPZ link.");

      closeNmpzPreviewModal();
      const fullShareUrl = `${window.location.origin}${data.sharePath}`;
      $("home-share-url").value = fullShareUrl;
      $("home-share-result").classList.remove("hidden");
      $("btn-visit-home-share").onclick = () => navigate(data.sharePath);
      copyText(fullShareUrl, "Custom NMPZ link copied (perspective locked)!");
    } catch (err) {
      showError("nmpz-preview-error", err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Home: Try Mystery Location
  $("btn-try-demo").addEventListener("click", async () => {
    const pick = SAMPLE_MYSTERY_URLS[Math.floor(Math.random() * SAMPLE_MYSTERY_URLS.length)];
    const mode = getActivePillMode("home-mode-pills");
    const showCompass = $("home-compass-toggle").checked;
    const guessingEnabled = $("home-guess-toggle").checked;
    showError("home-error", "");

    try {
      if (mode === "Custom NMPZ") {
        const res = await fetch("/api/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: pick, mode: "Custom NMPZ" }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not load mystery location.");
        openStandalonePano(data.pano, {
          mode: "Custom NMPZ",
          showCompass,
          originalUrl: pick,
          framingCustomNmpz: true,
        });
      } else if (guessingEnabled) {
        const res = await fetch("/api/share", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: pick, mode, showCompass, guessingEnabled: true }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not load mystery location.");
        navigate(data.sharePath);
      } else {
        const res = await fetch("/api/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: pick, mode }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Could not load mystery location.");
        openStandalonePano(data.pano, { mode, showCompass, originalUrl: pick });
      }
    } catch (err) {
      showError("home-error", err.message);
    }
  });

  // Challenge Builder: Load 5-round sample pack
  $("btn-fill-sample-chal").addEventListener("click", () => {
    $("chal-title").value = "World Landmarks Mystery Pack";
    $("chal-urls").value = SAMPLE_MYSTERY_URLS.join("\n");
    showToast("Loaded 5 mystery Street View locations!");
  });

  // Challenge Builder: Upload Photosphere / JPEG round
  $("btn-chal-upload").addEventListener("click", () => $("chal-file-input").click());
  $("chal-file-input").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    showError("chal-error", "");
    try {
      showToast("Uploading & checking image...");
      const meta = await uploadImageFile(file);
      openUploadLocModal(meta, (confirmed) => {
        chalUploadedRounds.push(confirmed);
        renderChalUploadsList();
        showToast("Uploaded round added to challenge!");
      });
    } catch (err) {
      showError("chal-error", err.message);
    }
  });

  // Challenge Builder: Generate Challenge
  $("btn-create-chal").addEventListener("click", async () => {
    const title = $("chal-title").value.trim() || "Custom Challenge";
    const mode = getActivePillMode("chal-mode-pills");
    const timeLimit = parseInt($("chal-timer").value, 10) || 0;
    const showCompass = $("chal-compass-toggle").checked;
    const urls = $("chal-urls")
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    showError("chal-error", "");
    if (urls.length === 0 && chalUploadedRounds.length === 0) {
      showError("chal-error", "Paste at least one Street View link or upload an image.");
      return;
    }

    const btn = $("btn-create-chal");
    btn.disabled = true;
    btn.textContent = "Creating challenge...";
    try {
      const res = await fetch("/api/challenges", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          mode,
          timeLimit,
          showCompass,
          urls,
          uploadedRounds: chalUploadedRounds.map((u) => ({
            uploadId: u.uploadId,
            mediaType: u.mediaType,
            lat: u.lat,
            lng: u.lng,
            origWidth: u.origWidth,
            origHeight: u.origHeight,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create challenge.");

      const fullUrl = `${window.location.origin}${data.sharePath}`;
      $("chal-share-url").value = fullUrl;
      $("chal-share-result").classList.remove("hidden");
      $("btn-play-chal").onclick = () => navigate(data.sharePath);
      copyText(fullUrl, `Challenge created (${data.roundCount} rounds) & link copied!`);
    } catch (err) {
      showError("chal-error", err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Generate Challenge Link";
    }
  });

  $("btn-copy-chal-share").addEventListener("click", () => {
    copyText($("chal-share-url").value, "Challenge link copied!");
  });

  // Pano HUD controls
  $("btn-pano-home").addEventListener("click", () => navigate("/"));
  $("btn-zoom-in").addEventListener("click", () => viewer && viewer.zoomIn());
  $("btn-zoom-out").addEventListener("click", () => viewer && viewer.zoomOut());
  $("btn-reset-cam").addEventListener("click", () => viewer && viewer.resetCamera());

  $("btn-screenshot").addEventListener("click", () => {
    if (!viewer) return;
    const dataUrl = viewer.captureScreenshot();
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = `shareloc-${Date.now()}.png`;
    a.click();
    showToast("Saved clean location-free screenshot!");
  });

  $("btn-hide-hud").addEventListener("click", () => setHudHidden(true));
  $("btn-show-hud").addEventListener("click", () => setHudHidden(false));

  $("btn-fullscreen").addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  });

  // Open Share Settings Modal from inside Blind Viewer
  $("btn-share-current").addEventListener("click", openShareModal);
  $("btn-close-share-modal").addEventListener("click", closeShareModal);
  $("btn-cancel-share-modal").addEventListener("click", closeShareModal);
  $("share-modal-overlay").addEventListener("click", (e) => {
    if (e.target === $("share-modal-overlay")) closeShareModal();
  });

  $("btn-confirm-share-modal").addEventListener("click", async () => {
    if (!viewer || !currentPanoData) return;

    // Resharing a multi-round challenge keeps the exact /c/<id> link & locked presets
    if (activeChallenge) {
      const shareUrl = `${window.location.origin}/c/${activeChallenge.id}`;
      copyText(shareUrl, "Challenge reshare link copied!");
      return;
    }

    // Recipients resharing a single-round link keep the exact original /v/<id> link & locked presets
    if (isRecipientView && currentViewId) {
      const shareUrl = `${window.location.origin}/v/${currentViewId}`;
      copyText(shareUrl, "Reshare link copied!");
      return;
    }

    const mode = getActivePillMode("modal-mode-pills");
    const showCompass = $("modal-compass-toggle").checked;
    const guessingEnabled = $("modal-guess-toggle").checked;
    showError("modal-share-error", "");

    const payload = currentAuthorUpload
      ? {
          uploadId: currentAuthorUpload.uploadId,
          mediaType: currentAuthorUpload.mediaType,
          lat: currentAuthorUpload.lat,
          lng: currentAuthorUpload.lng,
          origWidth: currentAuthorUpload.origWidth,
          origHeight: currentAuthorUpload.origHeight,
          mode,
          showCompass,
          guessingEnabled,
        }
      : {
          url: currentOriginalUrl || "",
          panoid: currentPanoData.panoid,
          mode,
          showCompass,
          guessingEnabled,
        };

    // Standard NMPZ always spawns facing the default road direction (server applies panoYaw, pitch=0, fov=75).
    // Custom NMPZ (and NM/Moving) preserves the author's current camera perspective.
    if (mode !== "NMPZ") {
      const cam = viewer.getCamera();
      payload.heading = cam.heading;
      payload.pitch = cam.pitch;
      payload.fov = cam.fov;
    }

    const btn = $("btn-confirm-share-modal");
    btn.disabled = true;
    try {
      const res = await fetch("/api/share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not create share link.");

      const fullUrl = `${window.location.origin}${data.sharePath}`;
      $("modal-share-url").value = fullUrl;
      $("modal-share-result").classList.remove("hidden");
      $("btn-open-modal-share").onclick = () => {
        closeShareModal();
        navigate(data.sharePath);
      };
      copyText(
        fullUrl,
        mode === "Custom NMPZ"
          ? "Custom NMPZ link copied (perspective locked)!"
          : "Blind share link copied!"
      );
    } catch (err) {
      showError("modal-share-error", err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $("btn-copy-modal-share").addEventListener("click", () => {
    copyText($("modal-share-url").value, "Blind share link copied!");
  });

  // BlindView & Challenge leaderboard controls
  $("btn-view-results").addEventListener("click", () => {
    if (activeChallenge) {
      if (chalCompletedRunId) showChallengeSummary();
    } else {
      openSavedBlindViewResults();
    }
  });
  $("btn-summary-reshare").addEventListener("click", openShareModal);
  $("btn-bv-back-pano").addEventListener("click", () => {
    $("blind-results-overlay").classList.add("hidden");
  });
  $("btn-bv-copy-link").addEventListener("click", () => {
    copyText(window.location.href, "Share link copied! Send it to friends to compare guesses.");
  });

  // Guessing mini-map 3-level size controls (↖ / ↘), pin toggle, & hover resize sync
  $("btn-map-grow").addEventListener("click", () => setMapSizeLevel(mapSizeLevel + 1));
  $("btn-map-shrink").addEventListener("click", () => setMapSizeLevel(mapSizeLevel - 1));

  $("btn-map-pin").addEventListener("click", () => {
    mapPinned = !mapPinned;
    localStorage.setItem("bv_map_pinned", mapPinned ? "1" : "0");
    applyMapSizePrefs();
  });

  const mapPanel = $("guess-map-panel");
  mapPanel.addEventListener("mouseenter", scheduleGuessMapResize);
  mapPanel.addEventListener("mouseleave", scheduleGuessMapResize);
  mapPanel.addEventListener("transitionend", () => guessMap && guessMap.invalidateSize());
  applyMapSizePrefs();

  $("btn-submit-guess").addEventListener("click", () => submitGuess(false));

  $("btn-next-round").addEventListener("click", () => {
    if (chalRoundIdx < activeChallenge.roundCount - 1) {
      loadChallengeRound(chalRoundIdx + 1);
    } else {
      showChallengeSummary();
    }
  });

  $("btn-play-again").addEventListener("click", () => {
    if (activeChallenge) startChallenge(activeChallenge.id);
  });

  $("btn-summary-home").addEventListener("click", () => navigate("/"));

  $("btn-copy-summary").addEventListener("click", () => {
    if (!activeChallenge) return;
    const total = chalResults.reduce((s, r) => s + r.score, 0);
    const maxTotal = activeChallenge.roundCount * 5000;
    const lines = [
      `ShareLoc Challenge — ${activeChallenge.title} (${activeChallenge.mode})`,
      `Total: ${total.toLocaleString()} / ${maxTotal.toLocaleString()}`,
      ...chalResults.map((r) => {
        const bar = r.score >= 4500 ? "🟩" : r.score >= 3000 ? "🟨" : r.score >= 1500 ? "🟧" : "🟥";
        return `${bar} R${r.roundIndex + 1}: ${r.score.toLocaleString()} pts (${r.timedOut ? "Timed out" : formatDistance(r.distanceKm)})`;
      }),
    ];
    copyText(lines.join("\n"), "Score card copied!");
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("upload-loc-overlay").classList.contains("hidden")) {
      closeUploadLocModal();
      return;
    }
    if (e.key === "Escape" && !$("nmpz-preview-overlay").classList.contains("hidden")) {
      closeNmpzPreviewModal();
      return;
    }
    if ($("view-pano").classList.contains("hidden")) return;
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;

    if (e.key === "Escape" && !$("share-modal-overlay").classList.contains("hidden")) {
      closeShareModal();
      return;
    }
    if (e.key === "h" || e.key === "H") {
      setHudHidden(!hudHidden);
    } else if (e.key === "r" || e.key === "R") {
      viewer && viewer.resetCamera();
    } else if (e.key === "+" || e.key === "=") {
      viewer && viewer.zoomIn();
    } else if (e.key === "-") {
      viewer && viewer.zoomOut();
    } else if (e.key === "f" || e.key === "F") {
      $("btn-fullscreen").click();
    } else if (e.code === "Space" && (activeChallenge || currentGuessingEnabled)) {
      e.preventDefault();
      if (activeChallenge && !$("round-result-overlay").classList.contains("hidden")) {
        $("btn-next-round").click();
      } else if (!roundSubmitted && guessCoords) {
        submitGuess(false);
      }
    }
  });
}

// ==================== BOOT ====================
initEvents();
handleRoute(window.location.pathname);
