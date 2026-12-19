FROM python:3.12-slim

WORKDIR /app
COPY backend/app.py /app/app.py
COPY static /app/static

ENV PYTHONUNBUFFERED=1
EXPOSE 8088

CMD ["python3", "/app/app.py"]
