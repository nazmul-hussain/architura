FROM python:3.13-slim
WORKDIR /app
RUN pip install --no-cache-dir "fastapi>=0.115,<1" "uvicorn>=0.34,<1" "httpx>=0.28,<1" "psycopg[binary,pool]>=3.2,<4" "redis>=5.2,<8"
COPY shared.py .
COPY catalog catalog
COPY orders orders
COPY receipts receipts
USER nobody
