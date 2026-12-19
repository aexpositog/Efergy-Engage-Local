# Efergy Engage Local Web App (Efergy Hub + Docker)

[🇪🇸 Leer en español](README.es.md)

Complete local replacement for the discontinued **Efergy Engage** cloud & mobile app, keeping your original **Efergy Engage Hub (`HH-1.0`)** running 100% locally on a **Raspberry Pi 3, Raspberry Pi 4, Mini PC, or any Docker-compatible host**.

---

## Architecture

> [!WARNING]
> **Electrical Safety:** If you are installing or adjusting the Efergy CT clamp inside your electrical panel, always turn off the main breaker first and never work on live mains wiring unless qualified. You perform any installation at your own risk.

![Efergy Hub & Raspberry Pi 3 Architecture](docs/images/architecture-diagram.jpg)

1. The **Efergy Transmitter** sends 433 MHz readings every 10 seconds to the **Efergy Hub (`HH-1.0`)**.
2. A **local DNS rewrite** (e.g. in AdGuard Home / Pi-hole / router: `*.sensornet.info` → Raspberry Pi 3 IP) redirects the Hub's HTTPS traffic to `powermeter_hub_server` (`legacy-nginx` + `hub-server`) running on the Raspberry Pi 3.
3. `hub-server` stores all 10-second readings and hourly aggregates in SQLite (`readings.db`) and optionally publishes live power to **Home Assistant** via **MQTT**.
4. **This app (`efergy-engage-app`)** mounts `readings.db` in read-only mode and serves a fast **PWA web dashboard** on port **`8088`** with live Watts, charts, Spanish 2.0TD / flat tariff billing, and CSV/Excel exports.

---

## Features
- **Live Power & 30-min Chart:** real-time Watts, active tariff period, and daily/weekly/monthly kWh & cost.
- **Fullscreen / Landscape History Chart (`/api/range`):** inspect any custom date range.
- **Spanish 2.0TD + Flat Tariff Support:** automatic Punta / Llano / Valle calculation including weekends and **Spanish national holidays** (fixed dates + Good Friday).
- **Tariff Switch Date & Power Price Proration:** switch from 2.0TD to a flat tariff (and new power prices) from a specific effective date without losing or overwriting historical costs.
- **Standby Reactive Offset Calibration (`power_offset_w`):** optional Watt offset to align CT clamp apparent-power readings with your utility smart meter.
- **Export (`CSV` & `XLS`):** raw 10-second readings, hourly, and daily summaries.
- **Flash-friendly RP3 Setup Tip:** store `readings.db` on a dedicated high-endurance / Industrial microSD via USB (`noatime,nofail` in `/etc/fstab`) and set `LOG_LEVEL: INFO` in `hub-server` to minimize SD wear.

---

## Quick Setup (Docker on Raspberry Pi 3/4 or Mini PC)
1. First, set up [`DevOldSchool/powermeter_hub_server`](https://github.com/DevOldSchool/powermeter_hub_server) on your Raspberry Pi (3/4) or Mini PC and point `*.sensornet.info` to its IP in your local DNS.
2. Adjust the volume path in `docker-compose.yml` if your `readings.db` directory differs from `/home/aexpositog/efergy/powermeter_hub_server/hub-server/data`.
3. Build and start the container:
   ```bash
   docker compose up -d --build
   ```
4. Open `http://<RASPBERRY_PI_IP>:8088` in your browser (or install it as a PWA on Android/iOS).

---

## Credits & References
- **Efergy Hub protocol emulation & SQLite/MQTT backend (`readings.db`):** [DevOldSchool/powermeter_hub_server](https://github.com/DevOldSchool/powermeter_hub_server)

---

## License & Disclaimer
- **License:** [CC BY-NC-SA 4.0](LICENSE) — Free for personal and non-commercial use. **Commercial use is strictly prohibited.**
- **Disclaimer:** This software and documentation are provided **"as is"** without any warranty. Installing and using this project is **entirely at your own risk**; the author assumes no liability for any damages or losses.
- **Trademarks:** *Efergy* and *Efergy Engage* are trademarks of their respective owners. This is an independent community project with no official affiliation.
