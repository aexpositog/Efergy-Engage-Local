import calendar
import html
import json
import os
import sqlite3
import mimetypes
from datetime import datetime, timedelta
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

DB_PATH = os.environ.get("DB_PATH", "/data/readings.db")
CONFIG_PATH = os.environ.get("CONFIG_PATH", "/config/settings.json")
STATIC_DIR = os.environ.get("STATIC_DIR", "/app/static")
PORT = int(os.environ.get("PORT", "8088"))

DEFAULT_SETTINGS = {
    "tariff_mode": "2.0td",
    "tariff_switch_date": "",
    "prev_tariff_mode": "2.0td",
    "tariff_eur_kwh": float(os.environ.get("DEFAULT_TARIFF", "0.15")),
    "tariff_punta": 0.195,
    "tariff_llano": 0.116,
    "tariff_valle": 0.079,
    "power_punta_kw": 4.60,
    "power_valle_kw": 4.60,
    "price_power_punta": 0.076,
    "price_power_valle": 0.007,
    "prev_price_power_punta": 0.076,
    "prev_price_power_valle": 0.007,
    "meter_rental_day": 0.0266,
    "bono_social_day": 0.024688,
    "elec_tax_pct": 5.11269,
    "iva_pct": 21.0,
    "monthly_budget_eur": float(os.environ.get("DEFAULT_BUDGET", "60.0")),
    "voltage": float(os.environ.get("MAINS_VOLTAGE", "230")),
    "power_factor": float(os.environ.get("POWER_FACTOR", "0.6")),
    "power_offset_w": float(os.environ.get("POWER_OFFSET_W", "250")),
    "currency": "€",
}


def load_settings():
    os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            merged = dict(DEFAULT_SETTINGS)
            merged.update(data)
            return merged
        except Exception:
            pass
    return dict(DEFAULT_SETTINGS)


def save_settings(new_data):
    current = load_settings()
    if new_data.get("tariff_mode") in ("single", "2.0td"):
        current["tariff_mode"] = new_data["tariff_mode"]
    if new_data.get("prev_tariff_mode") in ("single", "2.0td"):
        current["prev_tariff_mode"] = new_data["prev_tariff_mode"]
    if "tariff_switch_date" in new_data and isinstance(new_data["tariff_switch_date"], str):
        sw = new_data["tariff_switch_date"].strip()
        if sw == "":
            current["tariff_switch_date"] = ""
        else:
            try:
                datetime.strptime(sw, "%Y-%m-%d")
                current["tariff_switch_date"] = sw
            except ValueError:
                pass
    float_keys = (
        "tariff_eur_kwh",
        "tariff_punta",
        "tariff_llano",
        "tariff_valle",
        "power_punta_kw",
        "power_valle_kw",
        "price_power_punta",
        "price_power_valle",
        "prev_price_power_punta",
        "prev_price_power_valle",
        "meter_rental_day",
        "bono_social_day",
        "elec_tax_pct",
        "iva_pct",
        "monthly_budget_eur",
        "voltage",
        "power_factor",
        "power_offset_w",
    )
    for key in float_keys:
        if key in new_data and new_data[key] is not None:
            current[key] = float(new_data[key])
    if "currency" in new_data and isinstance(new_data["currency"], str):
        current["currency"] = new_data["currency"][:4]
    os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(current, f, indent=2)
    return current


def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only = ON;")
    return conn


def raw_to_watts(raw_val, settings):
    w = (settings["power_factor"] * settings["voltage"] * float(raw_val)) / 1000.0
    offset_w = max(0.0, float(settings.get("power_offset_w", 0.0)))
    return round(max(0.0, w - offset_w), 1)


def _easter_sunday(year):
    """Anonymous Gregorian algorithm for Easter Sunday."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return datetime(year, month, day).date()


# Festivos nacionales en España (ámbito nacional -> todo el día Valle en 2.0TD)
_SPAIN_FIXED_HOLIDAYS = {
    (1, 1),    # Año Nuevo
    (1, 6),    # Epifanía del Señor
    (5, 1),    # Fiesta del Trabajo
    (8, 15),   # Asunción de la Virgen
    (10, 12),  # Fiesta Nacional de España
    (11, 1),   # Todos los Santos
    (12, 6),   # Día de la Constitución
    (12, 8),   # Inmaculada Concepción
    (12, 25),  # Navidad
}


def is_spain_national_holiday(d):
    if (d.month, d.day) in _SPAIN_FIXED_HOLIDAYS:
        return True
    good_friday = _easter_sunday(d.year) - timedelta(days=2)
    return d == good_friday


def get_period_20td(dt):
    """Returns ('punta'|'llano'|'valle', label) for Spanish 2.0TD tariff."""
    if dt.weekday() >= 5 or is_spain_national_holiday(dt.date()):
        return "valle", "Valle"
    h = dt.hour
    if (10 <= h < 14) or (18 <= h < 22):
        return "punta", "Punta"
    if (8 <= h < 10) or (14 <= h < 18) or (22 <= h < 24):
        return "llano", "Llano"
    return "valle", "Valle"


def get_effective_tariff_mode(dt, settings):
    switch_str = (settings.get("tariff_switch_date") or "").strip()
    if switch_str:
        try:
            switch_date = datetime.strptime(switch_str, "%Y-%m-%d").date()
            if dt.date() < switch_date:
                prev = settings.get("prev_tariff_mode", "2.0td")
                return prev if prev in ("single", "2.0td") else "2.0td"
        except ValueError:
            pass
    return settings.get("tariff_mode", "2.0td")


def get_rate_for_dt(dt, settings):
    p_key, p_name = get_period_20td(dt)
    if get_effective_tariff_mode(dt, settings) == "2.0td":
        return float(settings.get(f"tariff_{p_key}", settings["tariff_eur_kwh"])), p_name, p_key
    return float(settings["tariff_eur_kwh"]), "Única", p_key


def compute_energy_and_cost(conn, start_ts, end_ts, settings, extra_cur_hour_start=None, extra_cur_kwh=0.0):
    rows = conn.execute(
        "SELECT hour_start, kwh FROM energy_hourly WHERE hour_start >= ? AND hour_start < ?",
        (start_ts, end_ts),
    ).fetchall()
    total_kwh = 0.0
    energy_cost = 0.0
    by_kwh = {"punta": 0.0, "llano": 0.0, "valle": 0.0}
    by_cost = {"punta": 0.0, "llano": 0.0, "valle": 0.0}
    has_cur = False

    offset_kwh = max(0.0, float(settings.get("power_offset_w", 0.0)) / 1000.0)
    for r in rows:
        hs = int(r["hour_start"])
        kwh = max(0.0, float(r["kwh"]) - offset_kwh)
        if extra_cur_hour_start is not None and hs == extra_cur_hour_start:
            has_cur = True
        dt = datetime.fromtimestamp(hs)
        rate, _, p_key = get_rate_for_dt(dt, settings)
        c = kwh * rate
        total_kwh += kwh
        energy_cost += c
        by_kwh[p_key] += kwh
        by_cost[p_key] += c

    if extra_cur_hour_start is not None and not has_cur and extra_cur_kwh > 0:
        if start_ts <= extra_cur_hour_start < end_ts:
            dt = datetime.fromtimestamp(extra_cur_hour_start)
            rate, _, p_key = get_rate_for_dt(dt, settings)
            c = extra_cur_kwh * rate
            total_kwh += extra_cur_kwh
            energy_cost += c
            by_kwh[p_key] += extra_cur_kwh
            by_cost[p_key] += c

    return (
        round(total_kwh, 3),
        round(energy_cost, 2),
        {k: round(v, 3) for k, v in by_kwh.items()},
        {k: round(v, 2) for k, v in by_cost.items()},
    )


def compute_power_cost(start_ts, end_ts, settings):
    if end_ts <= start_ts:
        return 0.0
    p_kw = float(settings.get("power_punta_kw", 0.0))
    v_kw = float(settings.get("power_valle_kw", 0.0))
    daily_curr = p_kw * float(settings.get("price_power_punta", 0.0)) + v_kw * float(settings.get("price_power_valle", 0.0))
    switch_str = (settings.get("tariff_switch_date") or "").strip()
    if switch_str:
        try:
            switch_ts = datetime.strptime(switch_str, "%Y-%m-%d").timestamp()
            daily_prev = p_kw * float(settings.get("prev_price_power_punta", settings.get("price_power_punta", 0.0))) + v_kw * float(settings.get("prev_price_power_valle", settings.get("price_power_valle", 0.0)))
            days_before = max(0.0, (min(end_ts, switch_ts) - start_ts) / 86400.0)
            days_after = max(0.0, (end_ts - max(start_ts, switch_ts)) / 86400.0)
            return days_before * daily_prev + days_after * daily_curr
        except ValueError:
            pass
    return ((end_ts - start_ts) / 86400.0) * daily_curr


def compute_bill(energy_cost, days, settings, power_cost_override=None):
    if power_cost_override is not None:
        power_cost = power_cost_override
    else:
        power_cost = days * (
            float(settings.get("power_punta_kw", 0.0)) * float(settings.get("price_power_punta", 0.0))
            + float(settings.get("power_valle_kw", 0.0)) * float(settings.get("price_power_valle", 0.0))
        )
    bono_cost = days * float(settings.get("bono_social_day", 0.0))
    rental_cost = days * float(settings.get("meter_rental_day", 0.0))
    other_cost = bono_cost + rental_cost

    base_iee = energy_cost + power_cost + bono_cost
    iee = base_iee * (float(settings.get("elec_tax_pct", 0.0)) / 100.0)
    base_iva = base_iee + iee + rental_cost
    iva = base_iva * (float(settings.get("iva_pct", 0.0)) / 100.0)
    taxes = iee + iva
    total = base_iva + iva

    return {
        "energy": round(energy_cost, 2),
        "power": round(power_cost, 2),
        "other": round(other_cost, 2),
        "taxes": round(taxes, 2),
        "fixed_and_taxes": round(power_cost + other_cost + taxes, 2),
        "total": round(total, 2),
    }


def query_live(minutes=30):
    settings = load_settings()
    minutes = max(5, min(1440, int(minutes)))
    now = datetime.now()
    now_ts = int(now.timestamp())

    start_today = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    start_yesterday = start_today - 86400
    start_week = start_today - (now.weekday() * 86400)
    start_month = int(now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp())
    start_recent = now_ts - (minutes * 60)

    conn = get_db()
    try:
        latest = conn.execute(
            """
            SELECT r.timestamp, r.value, l.label
            FROM readings r
            JOIN labels l ON r.label_id = l.label_id
            ORDER BY r.timestamp DESC
            LIMIT 1
            """
        ).fetchone()

        recent_rows = conn.execute(
            """
            SELECT timestamp, value
            FROM readings
            WHERE timestamp >= ?
            ORDER BY timestamp ASC
            """,
            (start_recent,),
        ).fetchall()

        cur_hour_start = int(now.replace(minute=0, second=0, microsecond=0).timestamp())
        cur_hour_rows = conn.execute(
            "SELECT AVG(value) AS avg_val, COUNT(*) AS cnt FROM readings WHERE timestamp >= ?",
            (cur_hour_start,),
        ).fetchone()

        cur_hour_kwh = 0.0
        if cur_hour_rows and cur_hour_rows["cnt"] > 0 and cur_hour_rows["avg_val"] is not None:
            avg_w = raw_to_watts(cur_hour_rows["avg_val"], settings)
            elapsed_hours = max((now_ts - cur_hour_start) / 3600.0, 1.0 / 360.0)
            cur_hour_kwh = (avg_w / 1000.0) * elapsed_hours

        end_now = now_ts + 3600
        kwh_today, cost_today, _, _ = compute_energy_and_cost(
            conn, start_today, end_now, settings, cur_hour_start, cur_hour_kwh
        )
        kwh_yesterday, cost_yesterday, _, _ = compute_energy_and_cost(
            conn, start_yesterday, start_today, settings
        )
        kwh_week, cost_week, _, _ = compute_energy_and_cost(
            conn, start_week, end_now, settings, cur_hour_start, cur_hour_kwh
        )
        kwh_month, cost_month_energy, month_by_period, _ = compute_energy_and_cost(
            conn, start_month, end_now, settings, cur_hour_start, cur_hour_kwh
        )

        days_in_month = calendar.monthrange(now.year, now.month)[1]
        elapsed_days = max((now_ts - start_month) / 86400.0, 0.05)
        end_month_ts = int(
            datetime(
                now.year + (1 if now.month == 12 else 0),
                1 if now.month == 12 else now.month + 1,
                1,
            ).timestamp()
        )

        power_so_far = compute_power_cost(start_month, now_ts, settings)
        power_forecast = compute_power_cost(start_month, end_month_ts, settings)

        bill_so_far = compute_bill(cost_month_energy, elapsed_days, settings, power_so_far)
        projected_energy_cost = round((cost_month_energy / elapsed_days) * days_in_month, 2)
        bill_forecast = compute_bill(projected_energy_cost, days_in_month, settings, power_forecast)

        watts = raw_to_watts(latest["value"], settings) if latest else 0.0
        last_ts = int(latest["timestamp"]) if latest else 0
        cur_rate, cur_period_name, _ = get_rate_for_dt(now, settings)

        # Downsample recent points while preserving gaps
        step = max(1, len(recent_rows) // 480)
        recent = []
        for r in recent_rows[::step]:
            ts = int(r["timestamp"])
            p_key, _ = get_period_20td(datetime.fromtimestamp(ts))
            recent.append({"t": ts, "w": raw_to_watts(r["value"], settings), "p": p_key})
        # Always include the very latest point if downsampled
        if recent_rows and recent and recent[-1]["t"] != int(recent_rows[-1]["timestamp"]):
            ts = int(recent_rows[-1]["timestamp"])
            p_key, _ = get_period_20td(datetime.fromtimestamp(ts))
            recent.append({"t": ts, "w": raw_to_watts(recent_rows[-1]["value"], settings), "p": p_key})

        gap_threshold_s = max(90, step * 25)

        return {
            "watts": watts,
            "raw": float(latest["value"]) if latest else 0.0,
            "sensor": latest["label"] if latest else "efergy",
            "timestamp": last_ts,
            "age_seconds": max(0, now_ts - last_ts) if last_ts else None,
            "active_period": cur_period_name,
            "active_rate": cur_rate,
            "kwh_today": kwh_today,
            "cost_today": cost_today,
            "kwh_yesterday": kwh_yesterday,
            "cost_yesterday": cost_yesterday,
            "kwh_week": kwh_week,
            "cost_week": cost_week,
            "kwh_month": kwh_month,
            "cost_month_energy": bill_so_far["energy"],
            "cost_month_power": bill_so_far["power"],
            "cost_month_other": bill_so_far["other"],
            "cost_month_taxes": bill_so_far["taxes"],
            "cost_month_fixed_taxes": bill_so_far["fixed_and_taxes"],
            "cost_month_total": bill_so_far["total"],
            "forecast_month_energy": bill_forecast["energy"],
            "forecast_month_power": bill_forecast["power"],
            "forecast_month_other": bill_forecast["other"],
            "forecast_month_taxes": bill_forecast["taxes"],
            "forecast_month_fixed_taxes": bill_forecast["fixed_and_taxes"],
            "forecast_month_total": bill_forecast["total"],
            "month_by_period": month_by_period,
            "days_elapsed": round(elapsed_days, 1),
            "days_in_month": days_in_month,
            "est_eur_hour": round((watts / 1000.0) * cur_rate, 3),
            "est_eur_day": round((watts / 1000.0) * 24.0 * cur_rate, 2),
            "recent": recent,
            "gap_threshold_s": gap_threshold_s,
            "minutes": minutes,
            "settings": settings,
        }
    finally:
        conn.close()


def make_bar(label, kwh, cost, by_kwh, by_cost, period_tag=None):
    return {
        "label": label,
        "kwh": kwh,
        "cost": cost,
        "punta_kwh": by_kwh["punta"],
        "llano_kwh": by_kwh["llano"],
        "valle_kwh": by_kwh["valle"],
        "punta_cost": by_cost["punta"],
        "llano_cost": by_cost["llano"],
        "valle_cost": by_cost["valle"],
        "period": period_tag,
    }


def query_history(period="day", date_str=None, start_str=None, end_str=None):
    settings = load_settings()
    now = datetime.now()
    if date_str:
        try:
            ref = datetime.strptime(date_str, "%Y-%m-%d")
        except ValueError:
            ref = now
    else:
        ref = now

    conn = get_db()
    try:
        bars = []
        if period == "custom" and start_str and end_str:
            try:
                d_start = datetime.strptime(start_str, "%Y-%m-%d").replace(hour=0, minute=0, second=0, microsecond=0)
                d_end = datetime.strptime(end_str, "%Y-%m-%d").replace(hour=0, minute=0, second=0, microsecond=0)
                if d_end < d_start:
                    d_start, d_end = d_end, d_start
                num_days = min(366, (d_end - d_start).days + 1)
                if num_days == 1:
                    for h in range(24):
                        h_dt = d_start + timedelta(hours=h)
                        hs = int(h_dt.timestamp())
                        kwh, cost, bk, bc = compute_energy_and_cost(conn, hs, hs + 3600, settings)
                        p_key, _ = get_period_20td(h_dt)
                        bars.append(make_bar(f"{h:02d}h", kwh, cost, bk, bc, p_key))
                else:
                    for d in range(num_days):
                        cur_d = d_start + timedelta(days=d)
                        ds = int(cur_d.timestamp())
                        kwh, cost, bk, bc = compute_energy_and_cost(conn, ds, ds + 86400, settings)
                        bars.append(make_bar(cur_d.strftime("%d/%m"), kwh, cost, bk, bc))
            except ValueError:
                pass
        elif period == "day":
            day_start = ref.replace(hour=0, minute=0, second=0, microsecond=0)
            for h in range(24):
                h_dt = day_start + timedelta(hours=h)
                hs = int(h_dt.timestamp())
                kwh, cost, bk, bc = compute_energy_and_cost(conn, hs, hs + 3600, settings)
                p_key, _ = get_period_20td(h_dt)
                bars.append(make_bar(f"{h:02d}h", kwh, cost, bk, bc, p_key))
        elif period == "week":
            day_names = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]
            monday = ref.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=ref.weekday())
            for d in range(7):
                ds = int((monday + timedelta(days=d)).timestamp())
                kwh, cost, bk, bc = compute_energy_and_cost(conn, ds, ds + 86400, settings)
                bars.append(make_bar(day_names[d], kwh, cost, bk, bc))
        elif period == "month":
            first_day = ref.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
            if first_day.month == 12:
                next_month = first_day.replace(year=first_day.year + 1, month=1)
            else:
                next_month = first_day.replace(month=first_day.month + 1)
            days_in_month = (next_month - first_day).days
            for d in range(days_in_month):
                ds = int((first_day + timedelta(days=d)).timestamp())
                kwh, cost, bk, bc = compute_energy_and_cost(conn, ds, ds + 86400, settings)
                bars.append(make_bar(str(d + 1), kwh, cost, bk, bc))
        elif period == "year":
            month_names = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"]
            for m in range(1, 13):
                ms_dt = ref.replace(month=m, day=1, hour=0, minute=0, second=0, microsecond=0)
                if m == 12:
                    me_dt = ms_dt.replace(year=ms_dt.year + 1, month=1)
                else:
                    me_dt = ms_dt.replace(month=m + 1)
                kwh, cost, bk, bc = compute_energy_and_cost(
                    conn, int(ms_dt.timestamp()), int(me_dt.timestamp()), settings
                )
                bars.append(make_bar(month_names[m - 1], kwh, cost, bk, bc))

        total_kwh = round(sum(b["kwh"] for b in bars), 3)
        total_cost = round(sum(b["cost"] for b in bars), 2)
        return {
            "period": period,
            "total_kwh": total_kwh,
            "total_cost": total_cost,
            "bars": bars,
        }
    finally:
        conn.close()


def parse_dt_param(val, default_dt, end_of_day=False):
    if not val:
        return default_dt
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(val, fmt)
        except ValueError:
            pass
    try:
        d = datetime.strptime(val, "%Y-%m-%d")
        return d.replace(hour=23, minute=59, second=59) if end_of_day else d.replace(hour=0, minute=0, second=0)
    except ValueError:
        return default_dt


def query_range(start_str=None, end_str=None):
    settings = load_settings()
    now = datetime.now()
    dt_end = parse_dt_param(end_str, now, end_of_day=True)
    dt_start = parse_dt_param(start_str, dt_end - timedelta(hours=24), end_of_day=False)
    if dt_end < dt_start:
        dt_start, dt_end = dt_end, dt_start
    # Cap range to 31 days for live-resolution chart
    if (dt_end - dt_start).total_seconds() > 31 * 86400:
        dt_start = dt_end - timedelta(days=31)

    start_ts = int(dt_start.timestamp())
    end_ts = int(dt_end.timestamp())
    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT timestamp, value FROM readings WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC",
            (start_ts, end_ts),
        ).fetchall()
        step = max(1, len(rows) // 900)
        points = []
        for r in rows[::step]:
            ts = int(r["timestamp"])
            p_key, _ = get_period_20td(datetime.fromtimestamp(ts))
            points.append({"t": ts, "w": raw_to_watts(r["value"], settings), "p": p_key})
        if rows and points and points[-1]["t"] != int(rows[-1]["timestamp"]):
            ts = int(rows[-1]["timestamp"])
            p_key, _ = get_period_20td(datetime.fromtimestamp(ts))
            points.append({"t": ts, "w": raw_to_watts(rows[-1]["value"], settings), "p": p_key})
        gap_threshold_s = max(90, step * 25)
        return {
            "recent": points,
            "gap_threshold_s": gap_threshold_s,
            "start": start_ts,
            "end": end_ts,
            "count": len(rows),
        }
    finally:
        conn.close()


def build_export(start_str=None, end_str=None, fmt="csv", granularity="raw"):
    settings = load_settings()
    now = datetime.now()
    dt_end = parse_dt_param(end_str, now, end_of_day=True)
    dt_start = parse_dt_param(start_str, dt_end.replace(hour=0, minute=0, second=0), end_of_day=False)
    if dt_end < dt_start:
        dt_start, dt_end = dt_end, dt_start

    start_ts = int(dt_start.timestamp())
    end_ts = int(dt_end.timestamp())
    conn = get_db()
    try:
        if granularity == "hourly":
            headers = ["Fecha", "Hora", "Energía (kWh)", "Punta (kWh)", "Llano (kWh)", "Valle (kWh)", "Coste (€)"]
            out_rows = []
            cur = dt_start.replace(minute=0, second=0, microsecond=0)
            limit = 0
            while cur <= dt_end and limit < 24 * 62:
                hs = int(cur.timestamp())
                kwh, cost, bk, _ = compute_energy_and_cost(conn, hs, hs + 3600, settings)
                out_rows.append([
                    cur.strftime("%Y-%m-%d"),
                    cur.strftime("%H:%M"),
                    f"{kwh:.4f}",
                    f"{bk['punta']:.4f}",
                    f"{bk['llano']:.4f}",
                    f"{bk['valle']:.4f}",
                    f"{cost:.4f}",
                ])
                cur += timedelta(hours=1)
                limit += 1
        elif granularity == "daily":
            headers = ["Fecha", "Energía (kWh)", "Punta (kWh)", "Llano (kWh)", "Valle (kWh)", "Coste (€)"]
            out_rows = []
            cur = dt_start.replace(hour=0, minute=0, second=0, microsecond=0)
            limit = 0
            while cur <= dt_end and limit < 366:
                ds = int(cur.timestamp())
                kwh, cost, bk, _ = compute_energy_and_cost(conn, ds, ds + 86400, settings)
                out_rows.append([
                    cur.strftime("%Y-%m-%d"),
                    f"{kwh:.3f}",
                    f"{bk['punta']:.3f}",
                    f"{bk['llano']:.3f}",
                    f"{bk['valle']:.3f}",
                    f"{cost:.2f}",
                ])
                cur += timedelta(days=1)
                limit += 1
        else:
            headers = ["Fecha", "Hora", "Potencia (W)", "Periodo 2.0TD", "Tarifa (€/kWh)"]
            rows = conn.execute(
                "SELECT timestamp, value FROM readings WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp ASC",
                (start_ts, end_ts),
            ).fetchall()
            out_rows = []
            for r in rows:
                dt = datetime.fromtimestamp(int(r["timestamp"]))
                rate, p_name, _ = get_rate_for_dt(dt, settings)
                watts = raw_to_watts(r["value"], settings)
                out_rows.append([
                    dt.strftime("%Y-%m-%d"),
                    dt.strftime("%H:%M:%S"),
                    f"{watts:.1f}",
                    p_name,
                    f"{rate:.4f}",
                ])
    finally:
        conn.close()

    fname_base = f"efergy_{dt_start.strftime('%Y-%m-%d')}_a_{dt_end.strftime('%Y-%m-%d')}_{granularity}"
    if fmt == "xls":
        lines = [
            '<html><head><meta charset="utf-8"></head><body><table border="1">',
            "<tr>" + "".join(f"<th>{html.escape(h)}</th>" for h in headers) + "</tr>",
        ]
        for row in out_rows:
            lines.append("<tr>" + "".join(f"<td>{html.escape(str(c))}</td>" for c in row) + "</tr>")
        lines.append("</table></body></html>")
        payload = "\n".join(lines).encode("utf-8")
        return payload, "application/vnd.ms-excel; charset=utf-8", f"{fname_base}.xls"

    csv_lines = [";".join(headers)]
    for row in out_rows:
        csv_lines.append(";".join(str(c).replace(";", ",") for c in row))
    payload = ("\ufeff" + "\r\n".join(csv_lines)).encode("utf-8")
    return payload, "text/csv; charset=utf-8", f"{fname_base}.csv"


class EngageHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send_json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            if path == "/api/live":
                qs = parse_qs(parsed.query)
                minutes = int(qs.get("minutes", ["30"])[0])
                return self._send_json(query_live(minutes))
            if path == "/api/range":
                qs = parse_qs(parsed.query)
                start_str = qs.get("start", [None])[0]
                end_str = qs.get("end", [None])[0]
                return self._send_json(query_range(start_str, end_str))
            if path == "/api/export":
                qs = parse_qs(parsed.query)
                start_str = qs.get("start", [None])[0]
                end_str = qs.get("end", [None])[0]
                fmt = qs.get("format", ["csv"])[0].lower()
                granularity = qs.get("granularity", ["raw"])[0].lower()
                payload, ctype, fname = build_export(start_str, end_str, fmt, granularity)
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(payload)
                return
            if path == "/api/history":
                qs = parse_qs(parsed.query)
                period = qs.get("period", ["day"])[0]
                date_str = qs.get("date", [None])[0]
                start_str = qs.get("start", [None])[0]
                end_str = qs.get("end", [None])[0]
                return self._send_json(query_history(period, date_str, start_str, end_str))
            if path == "/api/settings":
                return self._send_json(load_settings())
        except Exception as e:
            return self._send_json({"error": str(e)}, status=500)

        rel = "index.html" if path == "/" else path.lstrip("/")
        if ".." in rel:
            self.send_error(403)
            return
        full_path = os.path.join(STATIC_DIR, rel)
        if not os.path.isfile(full_path):
            full_path = os.path.join(STATIC_DIR, "index.html")
        mime, _ = mimetypes.guess_type(full_path)
        if full_path.endswith(".js"):
            mime = "application/javascript; charset=utf-8"
        elif full_path.endswith(".json"):
            mime = "application/manifest+json; charset=utf-8"
        elif full_path.endswith(".svg"):
            mime = "image/svg+xml"
        with open(full_path, "rb") as f:
            content = f.read()
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/settings":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                data = json.loads(raw.decode("utf-8"))
                updated = save_settings(data)
                return self._send_json(updated)
            except Exception as e:
                return self._send_json({"error": str(e)}, status=400)
        self.send_error(404)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), EngageHandler)
    print(f"Efergy Engage API & PWA listening on :{PORT}")
    server.serve_forever()
