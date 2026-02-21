/**
 * Internship Application Tracker API (Express + SQLite)
 * Resources: companies, applications, interviews, notes, timeline
 * Twist: timeline + status transition validation
 *
 * Required endpoints:
 *  - POST   /applications
 *  - PATCH  /applications/:id/status
 *  - POST   /applications/:id/interviews
 *  - GET    /applications?status=interview
 *
 * Added DELETE endpoints:
 *  - DELETE /applications/:id
 *  - DELETE /companies/:id
 *  - DELETE /applications/:id/interviews/:interviewId
 *  - DELETE /applications/:id/notes/:noteId
 */

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();

const app = express();
app.use(express.json());

// -----------------------------
// SQLite setup
// -----------------------------
const DB_PATH = path.join(__dirname, "tracker.db");
const db = new sqlite3.Database(DB_PATH);

// Promisified helpers
function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

function uuid() {
  return crypto.randomUUID();
}
function nowISO() {
  return new Date().toISOString();
}

function badRequest(res, message, details) {
  return res.status(400).json({ error: message, details });
}
function notFound(res, message) {
  return res.status(404).json({ error: message });
}

function validateISODate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

// -----------------------------
// Status transitions
// -----------------------------
const STATUSES = ["applied", "interview", "offer", "reject"];
const ALLOWED_TRANSITIONS = {
  applied: new Set(["interview", "reject"]),
  interview: new Set(["offer", "reject"]),
  offer: new Set([]),
  reject: new Set([]),
};

function isValidStatus(s) {
  return STATUSES.includes(s);
}
function canTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS[from];
  return !!allowed && allowed.has(to);
}

// -----------------------------
// DB init (tables + foreign keys)
// -----------------------------
async function initDb() {
  await run(`PRAGMA foreign_keys = ON;`);

  await run(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      website TEXT,
      location TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS applications (
      id TEXT PRIMARY KEY,
      companyId TEXT NOT NULL,
      position TEXT NOT NULL,
      source TEXT,
      status TEXT NOT NULL,
      appliedAt TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (companyId) REFERENCES companies(id) ON DELETE CASCADE
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS interviews (
      id TEXT PRIMARY KEY,
      applicationId TEXT NOT NULL,
      scheduledAt TEXT NOT NULL,
      type TEXT NOT NULL,
      location TEXT,
      interviewer TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (applicationId) REFERENCES applications(id) ON DELETE CASCADE
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      applicationId TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (applicationId) REFERENCES applications(id) ON DELETE CASCADE
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS timeline (
      id TEXT PRIMARY KEY,
      applicationId TEXT NOT NULL,
      at TEXT NOT NULL,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      data TEXT,
      FOREIGN KEY (applicationId) REFERENCES applications(id) ON DELETE CASCADE
    );
  `);
}

async function addTimeline(applicationId, type, message, dataObj) {
  const event = {
    id: uuid(),
    applicationId,
    at: nowISO(),
    type,
    message,
    data: dataObj ? JSON.stringify(dataObj) : null,
  };
  await run(
    `INSERT INTO timeline (id, applicationId, at, type, message, data)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [event.id, event.applicationId, event.at, event.type, event.message, event.data]
  );
  return event;
}

// -----------------------------
// Root
// -----------------------------
app.get("/", (_req, res) => {
  res.json({ ok: true, name: "Internship Tracker API (SQLite)" });
});

// -----------------------------
// Companies
// -----------------------------
app.post("/companies", async (req, res) => {
  try {
    const { name, website, location } = req.body ?? {};
    if (!name || typeof name !== "string" || !name.trim()) {
      return badRequest(res, "'name' is required and must be a non-empty string.");
    }

    const company = {
      id: uuid(),
      name: name.trim(),
      website: typeof website === "string" && website.trim() ? website.trim() : null,
      location: typeof location === "string" && location.trim() ? location.trim() : null,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };

    await run(
      `INSERT INTO companies (id, name, website, location, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [company.id, company.name, company.website, company.location, company.createdAt, company.updatedAt]
    );

    res.status(201).json(company);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

app.get("/companies", async (_req, res) => {
  try {
    const rows = await all(`SELECT * FROM companies ORDER BY createdAt DESC`);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

/**
 * DELETE /companies/:id
 * Cascades delete to applications -> interviews/notes/timeline (because of FK cascade)
 */
app.delete("/companies/:id", async (req, res) => {
  try {
    const companyId = req.params.id;
    const existing = await get(`SELECT id FROM companies WHERE id = ?`, [companyId]);
    if (!existing) return notFound(res, "Company not found.");

    await run(`DELETE FROM companies WHERE id = ?`, [companyId]);
    res.json({ ok: true, deletedCompanyId: companyId });
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

// -----------------------------
// Applications
// -----------------------------
app.post("/applications", async (req, res) => {
  try {
    const { companyId, position, source, appliedAt } = req.body ?? {};

    if (!companyId || typeof companyId !== "string") {
      return badRequest(res, "'companyId' is required and must be a string.");
    }
    const company = await get(`SELECT id FROM companies WHERE id = ?`, [companyId]);
    if (!company) return badRequest(res, "Company not found for given 'companyId'.");

    if (!position || typeof position !== "string" || !position.trim()) {
      return badRequest(res, "'position' is required and must be a non-empty string.");
    }

    let appliedAtISO = nowISO();
    if (appliedAt !== undefined) {
      const parsed = validateISODate(appliedAt);
      if (!parsed) return badRequest(res, "'appliedAt' must be a valid ISO date string.");
      appliedAtISO = parsed;
    }

    const application = {
      id: uuid(),
      companyId,
      position: position.trim(),
      source: typeof source === "string" && source.trim() ? source.trim() : null,
      status: "applied",
      appliedAt: appliedAtISO,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };

    await run(
      `INSERT INTO applications (id, companyId, position, source, status, appliedAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        application.id,
        application.companyId,
        application.position,
        application.source,
        application.status,
        application.appliedAt,
        application.createdAt,
        application.updatedAt,
      ]
    );

    await addTimeline(application.id, "created", "Application created with status 'applied'", {
      companyId,
      position: application.position,
      source: application.source,
    });

    res.status(201).json(application);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

app.get("/applications", async (req, res) => {
  try {
    const { status } = req.query;

    if (status !== undefined) {
      if (typeof status !== "string" || !isValidStatus(status)) {
        return badRequest(res, "Invalid status filter.", { allowed: STATUSES });
      }
      const rows = await all(
        `SELECT * FROM applications WHERE status = ? ORDER BY updatedAt DESC`,
        [status]
      );
      return res.json(rows);
    }

    const rows = await all(`SELECT * FROM applications ORDER BY updatedAt DESC`);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

app.patch("/applications/:id/status", async (req, res) => {
  try {
    const appId = req.params.id;
    const application = await get(`SELECT * FROM applications WHERE id = ?`, [appId]);
    if (!application) return notFound(res, "Application not found.");

    const { status: newStatus } = req.body ?? {};
    if (!newStatus || typeof newStatus !== "string") {
      return badRequest(res, "'status' is required and must be a string.");
    }
    if (!isValidStatus(newStatus)) {
      return badRequest(res, "Invalid status.", { allowed: STATUSES });
    }

    const oldStatus = application.status;
    if (oldStatus === newStatus) {
      return badRequest(res, "Status is already that value.", { status: oldStatus });
    }
    if (!canTransition(oldStatus, newStatus)) {
      return badRequest(res, "Invalid status transition.", {
        from: oldStatus,
        to: newStatus,
        allowedNext: Array.from(ALLOWED_TRANSITIONS[oldStatus] ?? []),
      });
    }

    const updatedAt = nowISO();
    await run(`UPDATE applications SET status = ?, updatedAt = ? WHERE id = ?`, [
      newStatus,
      updatedAt,
      appId,
    ]);

    await addTimeline(appId, "status_changed", `Status changed: '${oldStatus}' -> '${newStatus}'`, {
      from: oldStatus,
      to: newStatus,
    });

    const updated = await get(`SELECT * FROM applications WHERE id = ?`, [appId]);
    res.json(updated);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

/**
 * POST /applications/:id/interviews
 * Auto-change status: applied -> interview (and timeline log)
 */
app.post("/applications/:id/interviews", async (req, res) => {
  try {
    const appId = req.params.id;
    const application = await get(`SELECT * FROM applications WHERE id = ?`, [appId]);
    if (!application) return notFound(res, "Application not found.");

    const { scheduledAt, type, location, interviewer } = req.body ?? {};
    if (!scheduledAt) return badRequest(res, "'scheduledAt' is required (ISO date string).");

    const scheduledAtISO = validateISODate(scheduledAt);
    if (!scheduledAtISO) return badRequest(res, "'scheduledAt' must be a valid ISO date string.");

    // Auto status change
    if (application.status === "applied") {
      await run(`UPDATE applications SET status = ?, updatedAt = ? WHERE id = ?`, [
        "interview",
        nowISO(),
        appId,
      ]);
      await addTimeline(
        appId,
        "status_changed",
        "Status auto-changed: 'applied' -> 'interview' (interview created)",
        { from: "applied", to: "interview", reason: "interview_created" }
      );
    }

    const interview = {
      id: uuid(),
      applicationId: appId,
      scheduledAt: scheduledAtISO,
      type: typeof type === "string" && type.trim() ? type.trim() : "unspecified",
      location: typeof location === "string" && location.trim() ? location.trim() : null,
      interviewer: typeof interviewer === "string" && interviewer.trim() ? interviewer.trim() : null,
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };

    await run(
      `INSERT INTO interviews (id, applicationId, scheduledAt, type, location, interviewer, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        interview.id,
        interview.applicationId,
        interview.scheduledAt,
        interview.type,
        interview.location,
        interview.interviewer,
        interview.createdAt,
        interview.updatedAt,
      ]
    );

    await addTimeline(appId, "interview_created", `Interview scheduled (${interview.type})`, {
      interviewId: interview.id,
      scheduledAt: interview.scheduledAt,
      type: interview.type,
      location: interview.location,
      interviewer: interview.interviewer,
    });

    res.status(201).json(interview);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

app.post("/applications/:id/notes", async (req, res) => {
  try {
    const appId = req.params.id;
    const application = await get(`SELECT id FROM applications WHERE id = ?`, [appId]);
    if (!application) return notFound(res, "Application not found.");

    const { text } = req.body ?? {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return badRequest(res, "'text' is required and must be a non-empty string.");
    }

    const note = {
      id: uuid(),
      applicationId: appId,
      text: text.trim(),
      createdAt: nowISO(),
      updatedAt: nowISO(),
    };

    await run(
      `INSERT INTO notes (id, applicationId, text, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
      [note.id, note.applicationId, note.text, note.createdAt, note.updatedAt]
    );

    await addTimeline(appId, "note_added", "Note added", { noteId: note.id });

    res.status(201).json(note);
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

app.get("/applications/:id", async (req, res) => {
  try {
    const appId = req.params.id;

    const application = await get(`SELECT * FROM applications WHERE id = ?`, [appId]);
    if (!application) return notFound(res, "Application not found.");

    const company = await get(`SELECT * FROM companies WHERE id = ?`, [application.companyId]);

    const interviews = await all(
      `SELECT * FROM interviews WHERE applicationId = ? ORDER BY scheduledAt ASC`,
      [appId]
    );

    const notes = await all(
      `SELECT * FROM notes WHERE applicationId = ? ORDER BY createdAt DESC`,
      [appId]
    );

    const timeline = await all(
      `SELECT * FROM timeline WHERE applicationId = ? ORDER BY at ASC`,
      [appId]
    );

    // parse timeline.data JSON if exists
    const timelineParsed = timeline.map((t) => ({
      ...t,
      data: t.data ? JSON.parse(t.data) : null,
    }));

    res.json({
      ...application,
      company: company || null,
      interviews,
      notes,
      timeline: timelineParsed,
    });
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

/**
 * DELETE /applications/:id
 * Cascades delete interviews/notes/timeline due to FK cascade
 */
app.delete("/applications/:id", async (req, res) => {
  try {
    const appId = req.params.id;
    const existing = await get(`SELECT id FROM applications WHERE id = ?`, [appId]);
    if (!existing) return notFound(res, "Application not found.");

    await run(`DELETE FROM applications WHERE id = ?`, [appId]);
    res.json({ ok: true, deletedApplicationId: appId });
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

/**
 * DELETE /applications/:id/interviews/:interviewId
 */
app.delete("/applications/:id/interviews/:interviewId", async (req, res) => {
  try {
    const { id: appId, interviewId } = req.params;

    const interview = await get(
      `SELECT * FROM interviews WHERE id = ? AND applicationId = ?`,
      [interviewId, appId]
    );
    if (!interview) return notFound(res, "Interview not found for this application.");

    await run(`DELETE FROM interviews WHERE id = ?`, [interviewId]);

    await addTimeline(appId, "interview_deleted", "Interview deleted", {
      interviewId,
    });

    res.json({ ok: true, deletedInterviewId: interviewId, applicationId: appId });
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

/**
 * DELETE /applications/:id/notes/:noteId
 */
app.delete("/applications/:id/notes/:noteId", async (req, res) => {
  try {
    const { id: appId, noteId } = req.params;

    const note = await get(`SELECT * FROM notes WHERE id = ? AND applicationId = ?`, [
      noteId,
      appId,
    ]);
    if (!note) return notFound(res, "Note not found for this application.");

    await run(`DELETE FROM notes WHERE id = ?`, [noteId]);

    await addTimeline(appId, "note_deleted", "Note deleted", { noteId });

    res.json({ ok: true, deletedNoteId: noteId, applicationId: appId });
  } catch (e) {
    res.status(500).json({ error: "Server error", details: String(e.message || e) });
  }
});

// -----------------------------
// Start
// -----------------------------
const PORT = process.env.PORT || 3000;

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Internship Tracker API (SQLite) running on http://localhost:${PORT}`);
      console.log(`DB file: ${DB_PATH}`);
    });
  })
  .catch((err) => {
    console.error("Failed to init DB:", err);
    process.exit(1);
  });