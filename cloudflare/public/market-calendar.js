"use strict";

/*
 * NSE regular cash-session calendar.
 * Confirmed 2026 closures: NSE/CMTR/71775 (12-Dec-2025)
 * plus NSE/CMTR/72260 (12-Jan-2026), which added 15-Jan-2026.
 *
 * Do not infer future exchange holidays from public holidays or lunar dates.
 * Add a year only after NSE publishes its official trading-holiday circular.
 */
(function attachNseMarketCalendar(root, factory) {
  const api = factory();
  root.NSEMarketCalendar = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildNseMarketCalendar() {
  const CONFIRMED_CALENDARS = Object.freeze({
    2026: Object.freeze({
      source: "NSE/CMTR/71775 + NSE/CMTR/72260",
      holidays: Object.freeze({
        "2026-01-15": "Maharashtra Municipal Corporation Election",
        "2026-01-26": "Republic Day",
        "2026-03-03": "Holi",
        "2026-03-26": "Shri Ram Navami",
        "2026-03-31": "Shri Mahavir Jayanti",
        "2026-04-03": "Good Friday",
        "2026-04-14": "Dr. Baba Saheb Ambedkar Jayanti",
        "2026-05-01": "Maharashtra Day",
        "2026-05-28": "Bakri Id",
        "2026-06-26": "Muharram",
        "2026-09-14": "Ganesh Chaturthi",
        "2026-10-02": "Mahatma Gandhi Jayanti",
        "2026-10-20": "Dussehra",
        "2026-11-10": "Diwali-Balipratipada",
        "2026-11-24": "Prakash Gurpurb Sri Guru Nanak Dev",
        "2026-12-25": "Christmas"
      })
    })
  });

  // Muhurat trading is a special session, not a regular NIFTY cash session.
  // The normal signal engine deliberately remains disabled on this date.
  const SPECIAL_SESSIONS = Object.freeze({
    "2026-11-08": "Muhurat Trading"
  });

  function indiaParts(date) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return {
      year: Number(values.year),
      month: Number(values.month),
      day: Number(values.day),
      weekday: values.weekday,
      hour: Number(values.hour),
      minute: Number(values.minute)
    };
  }

  function getStatus(date = new Date()) {
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
      return { open: false, code: "INVALID_DATE", date: null, reason: "INVALID MARKET DATE" };
    }

    const parts = indiaParts(date);
    const dateKey = [
      parts.year,
      String(parts.month).padStart(2, "0"),
      String(parts.day).padStart(2, "0")
    ].join("-");
    const calendar = CONFIRMED_CALENDARS[parts.year];

    if (!calendar) {
      return {
        open: false,
        code: "CALENDAR_NOT_PUBLISHED",
        date: dateKey,
        reason: "NSE HOLIDAY CALENDAR NOT VERIFIED FOR " + parts.year
      };
    }

    if (SPECIAL_SESSIONS[dateKey]) {
      return {
        open: false,
        code: "SPECIAL_SESSION_BLOCKED",
        date: dateKey,
        reason: SPECIAL_SESSIONS[dateKey].toUpperCase() + " • REGULAR SIGNALS DISABLED"
      };
    }

    if (calendar.holidays[dateKey]) {
      return {
        open: false,
        code: "NSE_HOLIDAY",
        date: dateKey,
        reason: "NSE HOLIDAY • " + calendar.holidays[dateKey].toUpperCase()
      };
    }

    if (parts.weekday === "Sat" || parts.weekday === "Sun") {
      return {
        open: false,
        code: "WEEKEND",
        date: dateKey,
        reason: "WEEKEND • NSE CASH MARKET CLOSED"
      };
    }

    const minutes = parts.hour * 60 + parts.minute;
    if (minutes < 9 * 60 + 15 || minutes >= 15 * 60 + 30) {
      return {
        open: false,
        code: "OUTSIDE_CASH_HOURS",
        date: dateKey,
        reason: "OUTSIDE NSE CASH HOURS • 09:15–15:30 IST"
      };
    }

    return {
      open: true,
      code: "REGULAR_SESSION",
      date: dateKey,
      reason: "NSE CASH SESSION OPEN • 09:15–15:30 IST"
    };
  }

  return Object.freeze({
    getStatus,
    confirmedYears: Object.freeze([2026]),
    regularSession: Object.freeze({ open: "09:15", close: "15:30", timezone: "Asia/Kolkata" })
  });
});
