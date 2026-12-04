// How long records stay in the database. MongoDB's TTL monitor deletes each document this long after its date field
// (checked about once a minute); application code never deletes them.

// Operational records: records the admin console still reads a year later (a payment's webhook history, a booking's
// task runs) stay well inside it; the risk engine only reads the last 30 days.
export const OPERATIONAL_RECORD_TTL_SECONDS = 365 * 24 * 60 * 60;

// History: business events (analytics, fraud signals) and the admin audit log, kept for two years (owner's choice,
// 2026-12-05). Analytics ranges and audit look-ups older than that come back empty.
export const HISTORY_RECORD_TTL_SECONDS = 2 * 365 * 24 * 60 * 60;
