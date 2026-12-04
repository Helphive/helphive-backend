// How long operational records stay in the database. MongoDB's TTL monitor deletes each document this long after
// its date field (checked about once a minute). Records the admin console still reads a year later (a payment's
// webhook history, a booking's task runs) stay well inside it; the risk engine only reads the last 30 days.
// Business events and the admin audit log are deliberately kept: they have no TTL.
export const OPERATIONAL_RECORD_TTL_SECONDS = 365 * 24 * 60 * 60;
