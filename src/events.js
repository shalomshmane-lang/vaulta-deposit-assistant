// Analytics events (PRD section 10), saved in the local database. No analytics service.
function logEvent(conn, name, { persona = null, screen = null, props = {} } = {}) {
  conn.prepare('INSERT INTO events (name, persona_id, screen, properties) VALUES (?, ?, ?, ?)')
    .run(name, persona, screen, JSON.stringify(props));
}

module.exports = { logEvent };
