// Adding and editing connections: pick an engine, fill in the form, test, save.
import { api, esc, errText, ENGINES } from "./api.js";
import { icon } from "./icons.js";

const HINTS = {
  mssql: "Microsoft SQL Server, Azure SQL",
  postgres: "PostgreSQL and compatible",
  mysql: "MySQL, MariaDB",
  sqlite: "A database file",
  odbc: "Sybase, Oracle, DB2, Access…",
};

/**
 * Render the add/edit flow into `host`.
 * opts: { info, existing, heading, sub, onSaved(config), onCancel() }
 */
export function connectionFlow(host, opts) {
  const { info } = opts;
  host.classList.add("add-acct");
  const kinds = Object.keys(ENGINES).filter((k) => k !== "odbc" || info.odbc);

  function showTiles() {
    host.innerHTML = `
      <div class="aa-title">${esc(opts.heading || "Add a Connection")}</div>
      <p class="aa-sub">${esc(opts.sub || "Choose the kind of database to connect to.")}</p>
      <div class="aa-tiles">${kinds
        .map((k) => `<button class="aa-tile" data-kind="${k}"><span class="aa-mark" style="background:${ENGINES[k].color}">${icon(k === "sqlite" ? "doc" : k === "odbc" ? "plug" : "database")}</span><span class="aa-name">${esc(ENGINES[k].short)}</span><span class="aa-hint">${esc(HINTS[k])}</span></button>`)
        .join("")}</div>
      ${opts.onCancel ? `<div class="aa-actions" style="margin-top:18px"><button class="btn" data-act="cancel">Cancel</button></div>` : ""}`;
    host.querySelectorAll(".aa-tile").forEach((b) => (b.onclick = () => showForm({ kind: b.dataset.kind, encrypt: false, trustCert: true }, true)));
    host.querySelector('[data-act="cancel"]')?.addEventListener("click", () => opts.onCancel());
  }

  async function showForm(cfg, isNew) {
    const k = cfg.kind, eng = ENGINES[k];
    const server = k === "mssql" || k === "postgres" || k === "mysql";
    const field = (id, label, value = "", attrs = "", hint = "") => `<label><span>${esc(label)}${hint ? ` <i>${esc(hint)}</i>` : ""}</span><input type="text" data-f="${id}" value="${esc(value)}" spellcheck="false" autocomplete="off" ${attrs}></label>`;
    const toggle = (id, label, on, hint = "") => `<label class="toggle-row"><span>${esc(label)}${hint ? `<span class="th">${esc(hint)}</span>` : ""}</span><input type="checkbox" data-f="${id}" ${on ? "checked" : ""}><span class="switch"></span></label>`;
    // A saved password shows as dots. They stand in for it: the password itself stays in
    // the keychain, and is kept unless the field is changed.
    const MASK = "•".repeat(8);
    const hasPw = !isNew && cfg.id ? await api.hasPassword(cfg.id).catch(() => false) : false;
    let pwChanged = false;
    const pwField = (hint = "") => `<label><span>Password${hint ? ` <i>${esc(hint)}</i>` : ""}</span><input type="password" data-f="password" autocomplete="off" value="${hasPw ? MASK : ""}"></label>`;
    let body = "";
    if (server) {
      const hostPh = k === "mssql" ? "localhost, server\\instance or host,port" : "localhost";
      body += `<div class="aa-row">${field("host", k === "mssql" ? "Server" : "Host", cfg.host, `placeholder="${esc(hostPh)}"`)}${field("port", "Port", cfg.port || "", `placeholder="${eng.port}" inputmode="numeric"`)}</div>`;
      if (k === "mssql" && info.os === "windows") {
        body += `<div class="aa-auth"><span>Authentication</span><div class="seg" data-seg="auth"><label class="${cfg.windowsAuth ? "" : "on"}"><input type="radio" name="auth" value="sql" ${cfg.windowsAuth ? "" : "checked"}>SQL Server login</label><label class="${cfg.windowsAuth ? "on" : ""}"><input type="radio" name="auth" value="windows" ${cfg.windowsAuth ? "checked" : ""}>Windows</label></div></div>`;
      }
      body += `<div class="aa-row even" data-part="login">${field("user", "User", cfg.user, `placeholder="${k === "mssql" ? "sa" : k === "postgres" ? "postgres" : "root"}"`)}${pwField()}</div>`;
      body += field("database", "Database", cfg.database, `placeholder="${k === "postgres" ? "postgres" : "Server default"}"`, "optional");
      body += toggle("encrypt", k === "mssql" ? "Encrypt the connection" : "Require TLS", cfg.encrypt, k === "mssql" ? "The sign-in is always encrypted." : "Without this, TLS is still used when the server offers it.");
      body += toggle("trustCert", "Trust the server's certificate", cfg.trustCert, "Needed for self-signed certificates, common on local and test servers.");
    } else if (k === "sqlite") {
      body += `<label><span>Database file</span><div class="aa-file"><input type="text" data-f="file" value="${esc(cfg.file || "")}" spellcheck="false" placeholder="Path to a .db or .sqlite file"><button type="button" class="btn" data-act="browse">Browse…</button><button type="button" class="btn" data-act="newfile">New…</button></div></label>`;
    } else {
      body += `<label><span>Data source <i>a DSN name, or a full connection string</i></span><input type="text" data-f="odbc" list="odbc-dsns" value="${esc(cfg.odbc || "")}" spellcheck="false" placeholder="MyDataSource   or   Driver={…};Server=…;"><datalist id="odbc-dsns"></datalist></label>`;
      body += `<div class="aa-row even">${field("user", "User", cfg.user, "", "optional")}${pwField("optional")}</div>`;
    }
    host.innerHTML = `
      ${isNew ? `<button class="aa-back" data-act="back">${icon("chevronRight")}Back</button>` : ""}
      <div class="aa-title">${esc(isNew ? eng.name : "Edit Connection")}</div>
      <p class="aa-sub">${isNew ? "Passwords are kept in your system's keychain, not in Pear DB's files." : esc(eng.name)}</p>
      <form class="aa-form" autocomplete="off">
        ${field("name", "Name", cfg.name, `placeholder="${k === "sqlite" ? "The file's name" : k === "odbc" ? "The data source's name" : "The server's name"}"`, "optional")}
        ${body}
        <div class="aa-error" data-part="status"></div>
        <div class="aa-actions">
          <button type="button" class="btn" data-act="test">Test Connection</button>
          <span style="flex:1"></span>
          ${opts.onCancel ? `<button type="button" class="btn" data-act="cancel">Cancel</button>` : ""}
          <button type="submit" class="btn primary" data-act="save">${isNew ? "Add" : "Save"}</button>
        </div>
      </form>`;
    const $ = (sel) => host.querySelector(sel);
    const f = (id) => $(`[data-f="${id}"]`);
    const status = $('[data-part="status"]');
    const saveBtn = $('[data-act="save"]');
    let testedOk = false, failedOnce = false;

    // Segmented control + what it hides.
    const syncAuth = () => {
      const win = $('input[name="auth"]:checked')?.value === "windows";
      $('[data-part="login"]')?.classList.toggle("disabled", win);
      host.querySelectorAll('[data-part="login"] input').forEach((i) => (i.disabled = win));
    };
    host.querySelectorAll(".seg input").forEach((r) =>
      r.addEventListener("change", () => {
        r.closest(".seg").querySelectorAll("label").forEach((l) => l.classList.toggle("on", l.contains(r) ? r.checked : l.querySelector("input").checked));
        syncAuth();
      })
    );
    syncAuth();
    if (k === "odbc") {
      api.odbcSources().then((list) => {
        const dl = $("#odbc-dsns");
        if (dl) dl.innerHTML = list.map((s) => `<option value="${esc(s.name)}">${esc(s.driver)}</option>`).join("");
      }).catch(() => {});
    }
    $('[data-act="browse"]')?.addEventListener("click", async () => {
      const p = await api.pickDatabaseFile(false);
      if (p) f("file").value = p;
    });
    $('[data-act="newfile"]')?.addEventListener("click", async () => {
      const p = await api.pickDatabaseFile(true);
      if (p) f("file").value = p;
    });
    $('[data-act="back"]')?.addEventListener("click", showTiles);
    $('[data-act="cancel"]')?.addEventListener("click", () => opts.onCancel());
    host.querySelectorAll("input").forEach((i) => i.addEventListener("input", () => { testedOk = false; }));
    const pwEl = f("password");
    if (pwEl && hasPw) {
      // The dots are replaced as a whole: typing starts a new password.
      pwEl.addEventListener("focus", () => { if (!pwChanged) pwEl.select(); });
      pwEl.addEventListener("mouseup", (e) => { if (!pwChanged) { e.preventDefault(); pwEl.select(); } });
      pwEl.addEventListener("input", () => { pwChanged = true; });
    }

    const collect = () => {
      const val = (id) => f(id)?.value.trim() ?? "";
      const out = { ...cfg, kind: k, name: val("name") };
      if (server) {
        Object.assign(out, { host: val("host"), port: parseInt(val("port"), 10) || 0, database: val("database"), user: val("user"), encrypt: f("encrypt").checked, trustCert: f("trustCert").checked });
        out.windowsAuth = $('input[name="auth"]:checked')?.value === "windows";
      } else if (k === "sqlite") out.file = val("file");
      else Object.assign(out, { odbc: val("odbc"), user: val("user") });
      // A new connection always sends its password; an edited one only when it was
      // changed (clearing a saved one removes it). `null` keeps what is saved.
      const pw = f("password")?.value ?? "";
      const password = isNew ? pw : hasPw ? (pwChanged ? pw : null) : pw || null;
      return { config: out, password };
    };
    const validate = (c) => {
      if (server && !c.host) return "Enter the server's name or address.";
      if (k === "sqlite" && !c.file) return "Choose a database file.";
      if (k === "odbc" && !c.odbc) return "Enter a data source name or a connection string.";
      return "";
    };
    const say = (text, ok = false) => {
      status.textContent = text;
      status.classList.toggle("ok", ok);
    };
    const busy = (btn, on, label) => {
      host.querySelectorAll("button").forEach((b) => (b.disabled = on));
      if (on) {
        btn.dataset.label = btn.textContent;
        btn.innerHTML = `<span class="btn-spin"></span> ${esc(label)}`;
      } else if (btn.dataset.label) btn.textContent = btn.dataset.label;
    };
    const test = async (btn, label) => {
      const { config, password } = collect();
      const problem = validate(config);
      if (problem) {
        say(problem);
        return false;
      }
      busy(btn, true, label);
      say("");
      try {
        const version = await api.testConnection(config, password);
        say(`Connected. ${version}`, true);
        testedOk = true;
        return true;
      } catch (e) {
        say(errText(e));
        return false;
      } finally {
        busy(btn, false);
      }
    };
    $('[data-act="test"]').onclick = (e) => test(e.currentTarget, "Testing…");
    $("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      // Saving checks the connection first; a second click saves it anyway.
      if (!testedOk && !failedOnce) {
        const ok = await test(saveBtn, "Connecting…");
        if (!ok) {
          if (!validate(collect().config)) {
            failedOnce = true;
            saveBtn.textContent = "Save Anyway";
          }
          return;
        }
      }
      const { config, password } = collect();
      try {
        const saved = await api.saveConnection(config, password);
        opts.onSaved(saved);
      } catch (err) {
        say(errText(err));
      }
    });
    (f(server ? "host" : k === "sqlite" ? "file" : "odbc") || f("name")).focus();
  }

  if (opts.existing) showForm({ ...opts.existing }, false);
  else showTiles();
}

/** The flow in a dialog. Resolves with the saved connection, or null. */
export function connectionDialog(info, existing = null) {
  return new Promise((resolve) => {
    const back = document.createElement("div");
    back.className = "modal-back settings-back";
    back.innerHTML = `<div class="modal add-acct-modal" role="dialog"></div>`;
    const close = (v) => {
      back.classList.add("closing");
      setTimeout(() => back.remove(), 170);
      resolve(v);
    };
    back.addEventListener("mousedown", (e) => e.target === back && close(null));
    back.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") close(null);
    });
    document.body.appendChild(back);
    connectionFlow(back.firstElementChild, { info, existing, onSaved: close, onCancel: () => close(null) });
  });
}
