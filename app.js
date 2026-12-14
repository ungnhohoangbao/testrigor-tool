const PAGE_SIZE = 1000;
const MCP_URL = "https://api2.testrigor.com/api/v1/mcp";
const DB_NAME = "testrigor-execution-viewer";

const $ = (id) => document.getElementById(id);
const state = { run: "", meta: null, view: "script", page: 1, focusStep: 0 };

function setStatus(text, bad) {
  const node = $("status");
  node.textContent = text || "";
  node.classList.toggle("bad", Boolean(bad));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function firstLine(text) {
  const line = String(text || "").split("\n").find((item) => item.trim() && !item.trim().startsWith("//"));
  return line || "(không có mô tả)";
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "runId" });
      if (!db.objectStoreNames.contains("pages")) db.createObjectStore("pages");
      if (!db.objectStoreNames.contains("extra")) db.createObjectStore("extra");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbPut(store, value, key) {
  const db = await openDb();
  const tx = db.transaction(store, "readwrite");
  key === undefined ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key);
  await txDone(tx);
  db.close();
}

async function idbGet(store, key) {
  const db = await openDb();
  const tx = db.transaction(store, "readonly");
  const value = await new Promise((resolve, reject) => {
    const request = tx.objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return value;
}

async function idbAllMeta() {
  const db = await openDb();
  const tx = db.transaction("meta", "readonly");
  const rows = await new Promise((resolve, reject) => {
    const request = tx.objectStore("meta").getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
  db.close();
  rows.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  return rows;
}

function asExecution(payload) {
  if (payload && Array.isArray(payload.steps)) return payload;
  if (payload && payload.error) {
    const message = payload.error.message || payload.error;
    throw new Error(typeof message === "string" ? message : "TestRigor trả lỗi");
  }
  const result = (payload && payload.result) || {};
  const text = (result.content || []).filter((block) => block.type === "text").map((block) => block.text || "").join("");
  if (result.isError) throw new Error(text.slice(0, 500) || "get_execution_details failed");
  if (!text) throw new Error("Response không có nội dung execution");
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.steps)) throw new Error("JSON không có danh sách steps");
  return parsed;
}

function buildParts(execution, fields) {
  const steps = execution.steps;
  const pageCount = Math.max(1, Math.ceil(steps.length / PAGE_SIZE));
  const pages = [];
  const errors = [];
  const script = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const description = String(step.step_description || "");
    script.push("# step " + step.step, description || "(no step description)", "");
    if (step.status === "Failed") {
      errors.push({
        step: step.step,
        page: Math.floor(index / PAGE_SIZE) + 1,
        status: step.status,
        step_description: description,
        errors: step.errors || [],
        screenshot: step.screenshot || "",
      });
    }
  }
  for (let page = 0; page < pageCount; page += 1) {
    pages.push({
      page: page + 1,
      pageSize: PAGE_SIZE,
      steps: steps.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    });
  }
  const meta = {
    runId: fields.flowUuid,
    testSuiteId: fields.testSuiteId,
    taskId: fields.taskId,
    testCaseUuid: fields.testCaseUuid,
    flowUuid: fields.flowUuid,
    savedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    stepCount: steps.length,
    pageSize: PAGE_SIZE,
    pageCount,
    errorCount: errors.length,
    includeScreenshots: fields.includeScreenshots,
  };
  return { meta, pages, script: script.join("\n"), errors };
}

async function storeParts(parts) {
  const db = await openDb();
  const tx = db.transaction(["meta", "pages", "extra"], "readwrite");
  tx.objectStore("meta").put(parts.meta);
  tx.objectStore("extra").put(parts.script, parts.meta.runId + "#script");
  tx.objectStore("extra").put(parts.errors, parts.meta.runId + "#errors");
  const pages = tx.objectStore("pages");
  for (const page of parts.pages) pages.put(page, parts.meta.runId + "#" + page.page);
  await txDone(tx);
  db.close();
}

async function remember(execution, fields) {
  const parts = buildParts(execution, fields);
  await storeParts(parts);
  await refreshSaved(parts.meta.runId);
  await openRun(parts.meta.runId);
  showView("steps");
  return parts.meta;
}

async function refreshSaved(selectId) {
  const select = $("saved");
  const rows = await idbAllMeta();
  select.replaceChildren();
  if (!rows.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "Chưa có";
    select.appendChild(option);
    return;
  }
  for (const meta of rows) {
    const option = document.createElement("option");
    option.value = meta.runId;
    option.textContent = meta.savedAt + " · " + meta.stepCount + " steps · " + meta.errorCount + " lỗi";
    select.appendChild(option);
  }
  if (selectId) select.value = selectId;
}

async function openRun(runId) {
  const meta = await idbGet("meta", runId);
  if (!meta) throw new Error("Không thấy bản đã lưu");
  state.run = runId;
  state.meta = meta;
  state.page = 1;
  state.focusStep = 0;
  $("empty").hidden = true;
  $("viewer").hidden = false;
  $("meta").textContent = meta.stepCount + " steps · " + meta.pageCount + " trang · " + meta.errorCount + " lỗi · " + meta.savedAt;
  for (const name of ["script", "steps", "errors"]) {
    const node = $("view-" + name);
    node.replaceChildren();
    delete node.dataset.run;
  }
  showView(state.view === "steps" ? "script" : state.view);
}

function showView(name) {
  state.view = name;
  for (const view of ["script", "steps", "errors"]) {
    $("tab-" + view).setAttribute("aria-selected", view === name ? "true" : "false");
    $("view-" + view).hidden = view !== name;
  }
  if (name === "script") loadScript();
  if (name === "steps") loadPage(state.page);
  if (name === "errors") loadErrors();
}

async function loadScript() {
  const host = $("view-script");
  if (host.dataset.run === state.run) return;
  host.textContent = "Đang đọc script…";
  const text = await idbGet("extra", state.run + "#script");
  const pre = document.createElement("pre");
  pre.className = "script";
  pre.textContent = text || "";
  host.replaceChildren(pre);
  host.dataset.run = state.run;
}

function errorCopyBlock(item) {
  const lines = ["Step " + item.step + " " + (item.status || "")];
  for (const error of item.errors || []) {
    const text = String(error.error_description || "").trim();
    if (text) lines.push(text);
  }
  return lines.join("\n");
}

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => copyWithSelection(text));
  }
  return copyWithSelection(text);
}

function copyWithSelection(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "0";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.focus();
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (!copied) return Promise.reject(new Error("Không copy được"));
  return Promise.resolve();
}

function badge(status) {
  return '<span class="badge ' + escapeHtml(status) + '">' + escapeHtml(status) + "</span>";
}

function startShot(details) {
  const frame = details.querySelector(".frame");
  if (!frame || frame.dataset.started || !details.dataset.src) return;
  frame.dataset.started = "1";
  const loading = document.createElement("p");
  loading.className = "loading";
  loading.textContent = "Đang tải ảnh…";
  const image = document.createElement("img");
  image.className = "shot";
  image.alt = "screenshot step " + details.dataset.step;
  image.addEventListener("load", () => loading.remove());
  image.addEventListener("error", () => {
    loading.className = "shot-error";
    loading.textContent = "Không tải được ảnh";
  });
  frame.append(loading, image);
  image.src = details.dataset.src;
}

function attachShots(root) {
  root.querySelectorAll("button.shot").forEach((button) => {
    button.addEventListener("click", () => {
      const frame = button.nextElementSibling;
      if (!frame) return;
      if (frame.dataset.started && !frame.hidden) {
        frame.hidden = true;
        button.textContent = "Hiện ảnh";
        return;
      }
      frame.hidden = false;
      button.textContent = "Ẩn ảnh";
      if (frame.dataset.started) return;
      frame.dataset.started = "1";
      const loading = document.createElement("p");
      loading.className = "loading";
      loading.textContent = "Đang tải ảnh…";
      const image = document.createElement("img");
      image.className = "shot";
      image.alt = "screenshot step " + button.dataset.step;
      image.addEventListener("load", () => loading.remove());
      image.addEventListener("error", () => {
        loading.className = "shot-error";
        loading.textContent = "Không tải được ảnh";
      });
      frame.append(loading, image);
      image.src = button.dataset.src;
    });
  });
}

async function loadPage(page) {
  const host = $("view-steps");
  host.replaceChildren(document.createTextNode("Đang đọc trang " + page + "…"));
  const payload = await idbGet("pages", state.run + "#" + page);
  if (!payload) {
    host.textContent = "Không có trang " + page;
    return;
  }
  state.page = payload.page;
  const pager = document.createElement("div");
  pager.className = "pager";
  const prev = document.createElement("button");
  prev.type = "button";
  prev.textContent = "Trước";
  prev.disabled = payload.page <= 1;
  prev.addEventListener("click", () => loadPage(payload.page - 1));
  const next = document.createElement("button");
  next.type = "button";
  next.textContent = "Sau";
  next.disabled = payload.page >= state.meta.pageCount;
  next.addEventListener("click", () => loadPage(payload.page + 1));
  const numbers = document.createElement("div");
  numbers.className = "pages";
  const total = state.meta.pageCount;
  for (let number = 1; number <= total; number += 1) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = String(number);
    button.setAttribute("aria-label", "Trang " + number);
    if (number === payload.page) {
      button.className = "current";
      button.setAttribute("aria-current", "page");
    } else {
      button.addEventListener("click", () => loadPage(number));
    }
    numbers.appendChild(button);
  }
  const label = document.createElement("span");
  label.textContent = payload.steps.length + " step";
  pager.append(prev, numbers, next, label);

  const list = document.createElement("div");
  const fragment = document.createDocumentFragment();
  for (const step of payload.steps) {
    const details = document.createElement("details");
    details.className = "step";
    details.dataset.step = step.step;
    if (step.status === "Failed" || Number(step.step) === state.focusStep) details.open = true;
    const summary = document.createElement("summary");
    summary.innerHTML = '<span class="num">' + escapeHtml(step.step) + "</span>" + badge(step.status) + '<span class="line">' + escapeHtml(firstLine(step.step_description)) + "</span>";
    const body = document.createElement("div");
    body.className = "body";
    const pre = document.createElement("pre");
    pre.className = "desc";
    pre.textContent = step.step_description || "";
    body.appendChild(pre);
    if (step.screenshot) {
      details.dataset.src = step.screenshot;
      const frame = document.createElement("div");
      frame.className = "frame";
      body.appendChild(frame);
      details.addEventListener("toggle", () => {
        if (details.open) startShot(details);
      });
    }
    details.append(summary, body);
    fragment.appendChild(details);
    if (details.open) startShot(details);
  }
  list.appendChild(fragment);
  host.replaceChildren(pager, list);
  if (state.focusStep) {
    const target = list.querySelector('details[data-step="' + state.focusStep + '"]');
    if (target) target.scrollIntoView({ block: "start" });
    state.focusStep = 0;
  }
}

async function loadErrors() {
  const host = $("view-errors");
  if (host.dataset.run === state.run && host.childElementCount) return;
  host.textContent = "Đang đọc lỗi…";
  const errors = await idbGet("extra", state.run + "#errors");
  host.replaceChildren();
  host.dataset.run = state.run;
  if (!errors || !errors.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Không có step Failed.";
    host.appendChild(empty);
    return;
  }
  const bar = document.createElement("div");
  bar.className = "error-bar";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "ghost";
  copy.textContent = "Copy";
  copy.addEventListener("click", async () => {
    try {
      await copyText(errors.map(errorCopyBlock).join("\n\n"));
      copy.textContent = "Đã copy";
      window.setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    } catch (error) {
      setStatus(String(error.message || error), true);
    }
  });
  bar.appendChild(copy);
  host.appendChild(bar);
  for (const item of errors) {
    const card = document.createElement("article");
    card.className = "error-card";
    const title = document.createElement("h3");
    title.innerHTML = "Step " + escapeHtml(item.step) + " " + badge(item.status) + " · trang " + item.page;
    card.appendChild(title);
    for (const error of item.errors || []) {
      const text = String(error.error_description || "").trim();
      if (!text) continue;
      const pre = document.createElement("pre");
      pre.className = "desc";
      pre.textContent = text;
      card.appendChild(pre);
    }
    const jump = document.createElement("button");
    jump.type = "button";
    jump.className = "ghost";
    jump.textContent = "Mở step";
    jump.addEventListener("click", () => {
      state.page = item.page;
      state.focusStep = Number(item.step);
      showView("steps");
    });
    card.appendChild(jump);
    if (item.screenshot) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "shot";
      button.textContent = "Hiện ảnh";
      button.dataset.src = item.screenshot;
      button.dataset.step = item.step;
      const frame = document.createElement("div");
      frame.className = "frame";
      frame.hidden = true;
      card.append(button, frame);
    }
    host.appendChild(card);
  }
  attachShots(host);
}

const FORM_KEY = "testrigor-viewer-form";
const FORM_IDS = ["token", "executionUrl"];

function fieldsFromForm() {
  const executionUrl = $("executionUrl").value.trim();
  const parts = executionParts(executionUrl);
  return {
    token: $("token").value.trim(),
    executionUrl,
    testSuiteId: parts.testSuiteId || "",
    testCaseUuid: parts.testCaseUuid || "",
    testCaseRunId: parts.testCaseRunId || "",
    taskId: "",
    flowUuid: "",
    includeScreenshots: $("includeScreenshots").checked,
  };
}

function executionParts(value) {
  const text = String(value || "").trim();
  const match = text.match(/test-suites\/([^/]+)\/test-cases\/([^/]+)\/executions\/([^/?#]+)/);
  if (!match) return { testCaseRunId: text };
  return { testSuiteId: decodeURIComponent(match[1]), testCaseUuid: decodeURIComponent(match[2]), testCaseRunId: decodeURIComponent(match[3]) };
}

async function mcp(token, name, arguments_) {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      "personal-access-token": token,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: arguments_ },
    }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error("HTTP " + response.status);
  }
  if (payload && payload.error) {
    const message = payload.error.message || payload.error;
    throw new Error(typeof message === "string" ? message : "TestRigor trả lỗi");
  }
  const result = (payload && payload.result) || {};
  const text = (result.content || []).filter((block) => block.type === "text").map((block) => block.text || "").join("");
  if (result.isError) throw new Error(text.slice(0, 500) || name + " failed");
  if (!text) throw new Error(name + " không có nội dung");
  return JSON.parse(text);
}

async function findRun(token, suiteId, caseId, runId) {
  for (let page = 0; page < 20; page += 1) {
    const data = await mcp(token, "list_test_case_runs", {
      testSuiteId: suiteId,
      testCaseUuid: caseId,
      page,
      pageSize: 20,
    });
    const found = (data.runs || []).find((run) => run.test_case_run_id === runId);
    if (found) return found;
    if (page + 1 >= (data.total_pages || 1)) break;
  }
  throw new Error("Không thấy execution " + runId + " trong các lần chạy của case này");
}

function saveForm() {
  const fields = fieldsFromForm();
  try {
    const previous = JSON.parse(localStorage.getItem(FORM_KEY) || "{}");
    if (!fields.taskId) fields.taskId = previous.taskId || "";
    if (!fields.flowUuid) fields.flowUuid = previous.flowUuid || "";
    localStorage.setItem(FORM_KEY, JSON.stringify(fields));
  } catch (error) {
    setStatus("Không lưu được form trên trình duyệt này.", true);
  }
}

function restoreForm() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(FORM_KEY) || "null");
  } catch (error) {
    saved = null;
  }
  if (!saved) return;
  for (const id of FORM_IDS) {
    if (typeof saved[id] === "string") $(id).value = saved[id];
  }
  if (typeof saved.includeScreenshots === "boolean") {
    $("includeScreenshots").checked = saved.includeScreenshots;
  }
  if (saved.flowUuid && saved.taskId) {
    $("resolved").textContent = "Lần trước: suite " + (saved.testSuiteId || "") + " · case " + (saved.testCaseUuid || "") + " · flowUuid " + saved.flowUuid + " · taskId " + saved.taskId;
  }
}

for (const id of FORM_IDS) $(id).addEventListener("input", saveForm);
$("includeScreenshots").addEventListener("change", saveForm);
restoreForm();

$("fetch-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const fields = fieldsFromForm();
  const button = $("call");
  button.disabled = true;
  setStatus("Đang lấy flowUuid…");
  try {
    const fromLink = executionParts(fields.executionUrl);
    if (!fromLink.testSuiteId || !fromLink.testCaseUuid || !fromLink.testCaseRunId) {
      throw new Error("Link cần có test-suites, test-cases và executions");
    }
    const run = await findRun(fields.token, fields.testSuiteId, fields.testCaseUuid, fields.testCaseRunId);
    fields.taskId = run.task_id;
    fields.flowUuid = run.flow_uuid;
    $("resolved").textContent = "suite " + fields.testSuiteId + " · case " + fields.testCaseUuid + " · flowUuid " + fields.flowUuid + " · taskId " + fields.taskId;
    saveForm();
    try {
      const raw = JSON.parse(localStorage.getItem(FORM_KEY) || "{}");
      raw.taskId = fields.taskId;
      raw.flowUuid = fields.flowUuid;
      localStorage.setItem(FORM_KEY, JSON.stringify(raw));
    } catch (error) { /* the form text is already stored */ }
    setStatus("Đã có flowUuid. Đang gọi get_execution_details…");
    const execution = asExecution(await mcp(fields.token, "get_execution_details", {
      testSuiteId: fields.testSuiteId,
      taskId: fields.taskId,
      testCaseUuid: fields.testCaseUuid,
      flowUuid: fields.flowUuid,
      includeScreenshots: fields.includeScreenshots,
    }));
    const meta = await remember(execution, fields);
    setStatus("Đã lưu " + meta.stepCount + " steps, " + meta.errorCount + " lỗi.");
  } catch (error) {
    const message = String(error.message || error);
    const blocked = /fetch|network|cors|failed/i.test(message);
    setStatus(blocked ? "Trình duyệt chặn gọi thẳng TestRigor." : message, true);
  } finally {
    button.disabled = false;
  }
});

$("open-saved").addEventListener("click", async () => {
  if (!$("saved").value) return;
  setStatus("");
  try {
    await openRun($("saved").value);
  } catch (error) {
    setStatus(String(error.message || error), true);
  }
});

$("reset-saved").addEventListener("click", async () => {
  if (!window.confirm("Xóa hết bản đã lưu trong trình duyệt?")) return;
  try {
    const db = await openDb();
    const tx = db.transaction(["meta", "pages", "extra"], "readwrite");
    tx.objectStore("meta").clear();
    tx.objectStore("pages").clear();
    tx.objectStore("extra").clear();
    await txDone(tx);
    db.close();
    state.run = "";
    state.meta = null;
    state.page = 1;
    state.focusStep = 0;
    $("viewer").hidden = true;
    $("empty").hidden = false;
    await refreshSaved();
    setStatus("Đã xóa hết bản đã lưu.");
  } catch (error) {
    setStatus(String(error.message || error), true);
  }
});

for (const view of ["script", "steps", "errors"]) {
  $("tab-" + view).addEventListener("click", () => {
    if (!state.run) return;
    showView(view);
  });
}

refreshSaved().catch((error) => setStatus(String(error.message || error), true));
