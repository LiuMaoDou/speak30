FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 DATA=/data CONTENT=/content
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py ./
COPY web web
USER 10001:10001
CMD ["uvicorn","server:app","--host","0.0.0.0","--port","8000","--no-access-log","--forwarded-allow-ips","*"]
