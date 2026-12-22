FROM python:3.11-slim

WORKDIR /app

COPY server.py ./
COPY public ./public

RUN mkdir -p /app/data

ENV HOST=0.0.0.0
ENV PORT=8080

EXPOSE 8080

CMD ["python3", "server.py"]
