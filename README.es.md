# App Web Local Efergy Engage (Efergy Hub + Docker)

[🇬🇧 Read in English](README.md)

Sustituto 100% local de la nube y app móvil **Efergy Engage**, reutilizando tu **Efergy Engage Hub (`HH-1.0`)** original junto con una **Raspberry Pi 3, Raspberry Pi 4, Mini PC o cualquier equipo compatible con Docker**.

---

## Arquitectura

> [!WARNING]
> **Seguridad eléctrica:** Si vas a instalar o mover la pinza amperimétrica de Efergy dentro del cuadro eléctrico, corta siempre antes el interruptor general y no manipules cables con tensión sin la cualificación adecuada. Realizas cualquier instalación bajo tu exclusiva responsabilidad.

![Arquitectura Efergy Hub y Raspberry Pi 3](docs/images/architecture-diagram.jpg)

1. El **Transmisor Efergy** envía las lecturas cada 10 segundos por `433 MHz` al **Efergy Hub (`HH-1.0`)**.
2. Mediante una **reescritura DNS local** (por ejemplo en AdGuard Home / Pi-hole / router: `*.sensornet.info` → IP de la Raspberry Pi 3), el tráfico HTTPS del Hub se redirige a `powermeter_hub_server` (`legacy-nginx` + `hub-server`) en la RP3.
3. `hub-server` guarda todas las lecturas cada 10 s y los acumulados horarios en SQLite (`readings.db`) y, opcionalmente, publica la potencia en **Home Assistant** por **MQTT**.
4. **Esta app (`efergy-engage-app`)** lee `readings.db` en modo solo-lectura y ofrece una **web/PWA rápida** en el puerto **`8088`** con potencia en vivo, gráficos, cálculo de factura (2.0TD / tarifa fija) y exportación a CSV/Excel.

---

## Funcionalidades
- **Lectura en vivo y gráfico de 30 min:** vatios instantáneos, periodo tarifario activo y acumulado diario/semanal/mensual en kWh y €.
- **Gráfico histórico a pantalla completa (`/api/range`):** selector de rango de fechas (optimizado para móvil horizontal).
- **Tarifa 2.0TD (España) y Tarifa Única:** cálculo automático de Punta, Llano y Valle incluyendo fines de semana y **festivos nacionales de España** (fijos + Viernes Santo).
- **Fecha de cambio de tarifa y prorrateo de potencia:** permite cambiar de 2.0TD a tarifa única (y precios de potencia) a partir de una fecha concreta sin alterar el cálculo histórico anterior.
- **Calibración de desfase standby (`power_offset_w`):** ajuste opcional en vatios para cuadrar la reactiva de la pinza con el contador real de la distribuidora.
- **Exportación (`CSV` y `XLS`):** datos crudos cada 10 s, horarios y diarios.
- **Consejo de fiabilidad en RP3:** montar una microSD **Industrial** dedicada exclusivamente a `readings.db` (`noatime,nofail` en `/etc/fstab`) y poner `LOG_LEVEL: INFO` en `hub-server` para alargar al máximo la vida de las tarjetas.

---

## Instalación rápida (Docker en Raspberry Pi 3/4 o Mini PC)
1. Despliega primero [`DevOldSchool/powermeter_hub_server`](https://github.com/DevOldSchool/powermeter_hub_server) en tu Raspberry Pi (3/4) o Mini PC y redirige `*.sensornet.info` a su IP en tu DNS local.
2. Ajusta la ruta del volumen en `docker-compose.yml` si tu carpeta de `readings.db` es distinta de `/home/aexpositog/efergy/powermeter_hub_server/hub-server/data`.
3. Compila y arranca el contenedor:
   ```bash
   docker compose up -d --build
   ```
4. Abre `http://<IP_RASPBERRY_PI>:8088` en tu navegador (o instálala como PWA en Android/iOS).

---

## Créditos y referencias
- **Emulación del protocolo del Hub y backend SQLite/MQTT (`readings.db`):** [DevOldSchool/powermeter_hub_server](https://github.com/DevOldSchool/powermeter_hub_server)

---

## Licencia y exención de responsabilidad
- **Licencia:** [CC BY-NC-SA 4.0](LICENSE) — Uso libre únicamente para fines personales y no comerciales. **Queda prohibida cualquier comercialización.**
- **Responsabilidad:** Este software y su documentación se ofrecen **"tal cual"**, sin garantías de ningún tipo. Su instalación y uso se realizan **bajo tu propia responsabilidad**, quedando el autor exento de cualquier reclamación por daños.
- **Marcas registradas:** *Efergy* y *Efergy Engage* son marcas comerciales de sus respectivos propietarios. Este es un proyecto independiente de la comunidad sin afiliación oficial.
