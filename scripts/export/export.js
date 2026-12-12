/**
 * 기능 3: 세션 기록 추출 (전체 흐름)
 * 범위 고르기 → 자료 번호 매기기 → 자료 받기 → md 만들기 → zip → GM 브라우저에서 내려받기
 * GM만 실행할 수 있다. 채팅·저널·장면·파일은 읽기만 한다.
 */

import { MODULE_ID, getSetting, moduleFlags, kstDate, kstTime, safeFileName, escapeHtml } from "../common.js";
import { planAssets, collectAssets } from "./assets.js";
import { buildRecords, renderSessionMd, renderAssetListMd, renderJson } from "./chat-format.js";
import { makeZip, downloadBlob } from "./zip.js";
import { takeSnapshot, renderCharacterMd } from "../pc-snapshot.js";

let busy = false;

/* ---------------- 범위 ---------------- */

/**
 * 기록 시작/종료 표시를 sessionId로 짝지은 목록 (최신 먼저).
 * 기록은 채팅 메시지 안에만 있으므로, 채팅을 지우면 그 구간은 찾을 수 없다.
 * - 시작 표시가 없는 구간은 빠진다(시작이 기준).
 * - 종료 표시가 없는 구간:
 *   · 지금 기록 중인 세션이면 "진행 중" → 지금까지
 *   · 아니면 "종료 표시 없음" → 다음 세션의 기록 시작 직전까지(없으면 지금까지).
 *     종료 줄만 지워졌을 때 다음 세션 채팅까지 섞이지 않게 하기 위함.
 */
export function findSessions() {
  const map = new Map();
  const sorted = game.messages.contents.slice().sort((a, b) => a.timestamp - b.timestamp);
  for (const m of sorted) {
    const f = moduleFlags(m);
    if (f?.kind !== "marker" || !f.sessionId) continue;
    let s = map.get(f.sessionId);
    if (!s) map.set(f.sessionId, s = { sessionId: f.sessionId, name: f.name, start: null, end: null });
    if (f.action === "start" && !s.start) s.start = m;
    if (f.action === "end" && !s.end) s.end = m;
  }
  const state = getSetting("recordingState") ?? {};
  const list = [...map.values()].filter(s => s.start).sort((a, b) => a.start.timestamp - b.start.timestamp);
  list.forEach((s, i) => {
    s.inProgress = !s.end && !!state.active && state.sessionId === s.sessionId;
    const next = list[i + 1];
    s.endMissing = !s.end && !s.inProgress;
    // 끝 시각: 종료 표시 → (진행 중이면 지금) → 다음 기록 시작 직전 → 지금(null)
    s.rangeEnd = s.end?.timestamp ?? (s.inProgress || !next ? null : next.start.timestamp - 1);
  });
  return list.reverse();
}

function sessionLabel(s) {
  const d = kstDate(s.start.timestamp).slice(5).replace("-", "/");
  let end;
  if (s.end) end = kstTime(s.end.timestamp).slice(0, 5);
  else if (s.inProgress) end = "진행 중";
  else end = "종료 표시 없음";
  return `${s.name} · ${d} ${kstTime(s.start.timestamp).slice(0, 5)}~${end}`;
}

function pickSession(sessions) {
  const options = sessions.map((s, i) =>
    `<option value="${i}"${i === 0 ? " selected" : ""}>${escapeHtml(sessionLabel(s))}</option>`).join("");
  return foundry.applications.api.DialogV2.wait({
    window: { title: game.i18n.localize("GSL.Dialog.pickTitle") },
    content: `<div class="gsl-dialog"><div class="form-group">
        <label>${game.i18n.localize("GSL.Dialog.pickLabel")}</label>
        <select name="session">${options}</select></div></div>`,
    buttons: [
      {
        action: "ok",
        icon: "fas fa-file-archive",
        label: game.i18n.localize("GSL.Dialog.pickButton"),
        default: true,
        // null을 돌려주면 DialogV2가 버튼 이름("ok")을 대신 돌려주므로 false로
        callback: (_event, button) => sessions[Number(button.form.elements.session?.value)] ?? false
      },
      { action: "cancel", label: game.i18n.localize("GSL.Dialog.cancel"), callback: () => false }
    ],
    rejectClose: false
  }).then(r => (r && typeof r === "object" ? r : null));
}

/* ---------------- 진행 표시 (GM 화면에만 생김) ---------------- */

class ProgressBox {
  constructor(title) {
    this.el = document.createElement("div");
    this.el.className = "gsl-progress";
    this.el.innerHTML = `<div class="gsl-progress-title">${escapeHtml(title)}</div>
      <div class="gsl-progress-text"></div>
      <div class="gsl-progress-track"><div class="gsl-progress-fill"></div></div>`;
    document.body.appendChild(this.el);
  }
  set(text, ratio = null) {
    this.el.querySelector(".gsl-progress-text").textContent = text;
    if (ratio !== null) this.el.querySelector(".gsl-progress-fill").style.width = `${Math.round(ratio * 100)}%`;
  }
  finish(text, isError = false) {
    this.set(text, isError ? null : 1);
    this.el.classList.add(isError ? "error" : "done");
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "닫기";
    close.addEventListener("click", () => this.el.remove());
    this.el.appendChild(close);
    if (!isError) setTimeout(() => this.el.remove(), 15_000);
  }
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

/* ---------------- 캐릭터 변화 ---------------- */

/**
 * Start snapshot from the start marker; end snapshot from the end marker,
 * or the current state when the session is still being recorded.
 * Sessions recorded before this feature have no snapshot and get no file.
 */
function characterChanges(session) {
  try {
    const startSnap = moduleFlags(session.start)?.snapshot ?? null;
    if (!startSnap) return null;
    let endSnap = session.end ? moduleFlags(session.end)?.snapshot ?? null : null;
    const endIsNow = !endSnap && session.inProgress;
    if (endIsNow) endSnap = takeSnapshot();
    return renderCharacterMd(session, startSnap, endSnap, endIsNow);
  } catch (err) {
    console.error(`${MODULE_ID} | 캐릭터 변화 만들기 실패`, err);
    return null;
  }
}

/* ---------------- 실행 ---------------- */

export async function runExport({ sessionId } = {}) {
  if (!game.user.isGM) return;
  if (busy) return ui.notifications.warn(game.i18n.localize("GSL.Notify.exportBusy"));

  const sessions = findSessions();
  if (!sessions.length) return ui.notifications.warn(game.i18n.localize("GSL.Notify.noSession"));
  // 기록 종료 직후 "예"는 방금 끝낸 세션을 바로 추출한다.
  // 추출 버튼·/기록추출은 구간이 1개여도 항상 목록을 보여 준다(무엇을 추출하는지 보이게).
  let session = sessionId ? sessions.find(s => s.sessionId === sessionId) : null;
  if (!session) session = await pickSession(sessions);
  if (!session) return;

  busy = true;
  const progress = new ProgressBox(`세션 기록 추출: ${session.name}`);
  try {
    const exportedAt = Date.now();
    const startTs = session.start.timestamp;
    const endTs = session.rangeEnd ?? exportedAt;
    const messages = game.messages.contents
      .filter(m => m.timestamp >= startTs && m.timestamp <= endTs)
      .sort((a, b) => a.timestamp - b.timestamp);

    progress.set(`채팅 정리 중… ${messages.length}줄`, 0);
    const plan = planAssets(messages);

    const files = await collectAssets(plan.entries, {
      imageMode: getSetting("imageMode"),
      onProgress: (i, n, name) => progress.set(`자료 수집 ${i} / ${n}: ${name}`, (i / n) * 0.8)
    });

    const records = buildRecords(messages, session, plan.byMessageId);
    const zipFiles = [
      { path: "세션기록.md", data: renderSessionMd(session, messages, records, exportedAt) },
      { path: "자료목록.md", data: renderAssetListMd(session, plan.entries) },
      ...files
    ];
    const characterMd = characterChanges(session);
    if (characterMd) zipFiles.splice(2, 0, { path: "캐릭터변화.md", data: characterMd });
    if (getSetting("includeJson")) {
      zipFiles.push({ path: "세션기록.json", data: renderJson(session, records, plan.entries, exportedAt) });
    }

    progress.set("zip 만드는 중…", 0.85);
    const blob = await makeZip(zipFiles, (i, n) => progress.set(`zip 만드는 중… ${i} / ${n}`, 0.85 + (i / n) * 0.15));
    const filename = `세션기록_${kstDate(startTs)}_${safeFileName(session.name)}.zip`;
    downloadBlob(blob, filename);

    const failed = plan.entries.reduce((n, e) => n + e.failures.length, 0);
    progress.finish(`완료: ${filename} (${formatSize(blob.size)}) · 메시지 ${records.length}줄 · 자료 ${plan.entries.length}개${failed ? ` · 받지 못한 파일 ${failed}개` : ""}`);
    ui.notifications.info(game.i18n.localize("GSL.Notify.exportDone"));
  } catch (err) {
    console.error(`${MODULE_ID} | 추출 실패`, err);
    progress.finish(`오류: ${err?.message ?? err}`, true);
    ui.notifications.error(game.i18n.localize("GSL.Notify.exportFail"));
  } finally {
    busy = false;
  }
}
