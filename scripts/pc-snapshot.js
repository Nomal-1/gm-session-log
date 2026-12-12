/**
 * Feature 4: PC state snapshot
 *
 * When recording starts and ends, the state of every player character (the
 * character assigned to each non-GM user) is stored in the marker message's
 * flags. The export compares the two and writes "캐릭터변화.md".
 * This file only reads actors; it never changes them.
 */

import { kstDate, kstTime, htmlToText } from "./common.js";

const ABILITIES = [
  ["str", "근력"], ["dex", "민첩"], ["con", "체력"],
  ["int", "지능"], ["wis", "지혜"], ["cha", "매력"]
];

/** Characters assigned to non-GM users (one per actor). */
function playerCharacters() {
  const seen = new Map();
  for (const u of game.users) {
    if (u.isGM || !u.character || seen.has(u.character.id)) continue;
    seen.set(u.character.id, { actor: u.character, user: u.name });
  }
  return [...seen.values()];
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function itemNames(actor, type) {
  return actor.items.filter(i => i.type === type).map(i => i.name).sort((a, b) => a.localeCompare(b, "ko"));
}

function actorSnapshot(actor, user) {
  const s = actor.system ?? {};
  const at = s.attributes ?? {};
  const abilities = {};
  for (const [key] of ABILITIES) {
    const a = s.abilities?.[key];
    if (a) abilities[key] = { value: num(a.value), debility: !!a.debility };
  }
  const dmg = at.damage ?? {};
  return {
    id: actor.id,
    name: actor.name,
    user,
    class: s.details?.class ?? "",
    level: num(at.level?.value),
    xp: num(at.xp?.value),
    hp: num(at.hp?.value),
    hpMax: num(at.hp?.max),
    armor: num(at.ac?.value),
    damage: [dmg.value, dmg.misc ? `+${dmg.misc}` : ""].join(""),
    coin: num(at.coin?.value),
    alignment: s.details?.alignment?.value ?? "",
    abilities,
    moves: itemNames(actor, "move"),
    spells: actor.items.filter(i => i.type === "spell")
      .map(i => ({ name: i.name, level: num(i.system?.spellLevel), prepared: !!i.system?.prepared }))
      .sort((a, b) => a.name.localeCompare(b.name, "ko")),
    equipment: actor.items.filter(i => i.type === "equipment")
      .map(i => ({ name: i.name, qty: num(i.system?.quantity) ?? 1, uses: num(i.system?.uses) }))
      .sort((a, b) => a.name.localeCompare(b.name, "ko")),
    bonds: actor.items.filter(i => i.type === "bond").map(i => htmlToText(i.name)).filter(Boolean)
  };
}

/** Snapshot of all player characters right now. Never throws. */
export function takeSnapshot() {
  const actors = [];
  for (const { actor, user } of playerCharacters()) {
    try {
      actors.push(actorSnapshot(actor, user));
    } catch (err) {
      console.error(`gm-session-log | PC 상태 읽기 실패: ${actor?.name}`, err);
    }
  }
  return { at: Date.now(), actors };
}

/* ---------------- diff ---------------- */

/** Multiset difference: items in a that are not matched in b. */
function minus(a, b) {
  const left = [...b];
  const out = [];
  for (const x of a) {
    const i = left.indexOf(x);
    if (i >= 0) left.splice(i, 1);
    else out.push(x);
  }
  return out;
}

function fmt(v) {
  return v === null || v === undefined || v === "" ? "-" : String(v);
}

function equipLabel(e) {
  const parts = [e.name];
  if (e.qty !== null && e.qty !== 1) parts.push(`×${e.qty}`);
  if (e.uses) parts.push(`(사용 ${e.uses})`);
  return parts.join(" ");
}

function spellLabel(sp) {
  return sp.level !== null ? `${sp.name} (${sp.level}레벨)` : sp.name;
}

function diffActor(a, b) {
  const lines = [];
  const change = (label, x, y) => {
    if (fmt(x) !== fmt(y)) lines.push(`- ${label}: ${fmt(x)} → ${fmt(y)}`);
  };
  change("직업", a.class, b.class);
  change("레벨", a.level, b.level);
  change("경험치", a.xp, b.xp);
  change("최대 HP", a.hpMax, b.hpMax);
  change("HP", a.hp, b.hp);
  change("장갑", a.armor, b.armor);
  change("피해 주사위", a.damage, b.damage);
  change("성향", a.alignment, b.alignment);
  change("코인", a.coin, b.coin);
  for (const [key, label] of ABILITIES) {
    const x = a.abilities?.[key];
    const y = b.abilities?.[key];
    if (!x || !y) continue;
    change(label, x.value, y.value);
    if (x.debility !== y.debility) lines.push(`- ${label} 약화: ${y.debility ? "생김" : "풀림"}`);
  }
  const list = (label, added, removed) => {
    if (added.length) lines.push(`- ${label} 추가: ${added.join(", ")}`);
    if (removed.length) lines.push(`- ${label} 삭제: ${removed.join(", ")}`);
  };
  list("액션", minus(b.moves, a.moves), minus(a.moves, b.moves));
  const sa = a.spells.map(spellLabel);
  const sb = b.spells.map(spellLabel);
  list("주문", minus(sb, sa), minus(sa, sb));
  const ea = a.equipment.map(equipLabel);
  const eb = b.equipment.map(equipLabel);
  list("장비", minus(eb, ea), minus(ea, eb));
  list("인연", minus(b.bonds, a.bonds), minus(a.bonds, b.bonds));
  return lines;
}

function stateTable(snap) {
  const lines = [
    "| 캐릭터 | 플레이어 | 직업 | 레벨 | 경험치 | HP | 장갑 | 피해 | 근 | 민 | 체 | 지 | 혜 | 매 |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"
  ];
  for (const a of snap.actors) {
    const ab = ABILITIES.map(([k]) => {
      const x = a.abilities?.[k];
      return x ? `${fmt(x.value)}${x.debility ? "(약화)" : ""}` : "-";
    });
    lines.push(`| ${a.name} | ${a.user} | ${fmt(a.class)} | ${fmt(a.level)} | ${fmt(a.xp)} | ${fmt(a.hp)}/${fmt(a.hpMax)} | ${fmt(a.armor)} | ${fmt(a.damage)} | ${ab.join(" | ")} |`);
  }
  return lines;
}

function fullList(a) {
  const lines = [`### ${a.name}`, ""];
  lines.push(`- 액션: ${a.moves.join(", ") || "-"}`);
  if (a.spells.length) {
    lines.push(`- 주문: ${a.spells.map(sp => `${spellLabel(sp)}${sp.prepared ? "" : " [미준비]"}`).join(", ")}`);
  }
  lines.push(`- 장비: ${a.equipment.map(equipLabel).join(", ") || "-"}`);
  if (a.bonds.length) lines.push(`- 인연: ${a.bonds.join(" / ")}`);
  lines.push("");
  return lines;
}

/**
 * @param {object} session  from findSessions()
 * @param {object|null} startSnap
 * @param {object|null} endSnap
 * @param {boolean} endIsNow  end snapshot was taken at export time
 * @returns {string|null}   markdown, or null when there is no start snapshot
 */
export function renderCharacterMd(session, startSnap, endSnap, endIsNow) {
  if (!startSnap?.actors) return null;
  const end = endSnap?.actors ? endSnap : null;
  const lines = [
    `# 캐릭터 변화: ${session.name}`,
    "",
    `- 비교: 기록 시작 ${kstDate(startSnap.at)} ${kstTime(startSnap.at)} → ${end ? `${endIsNow ? "추출 시점" : "기록 종료"} ${kstTime(end.at)}` : "(끝 상태 없음)"}`,
    "- 대상: 플레이어에게 배정된 캐릭터",
    ""
  ];
  if (!end) return lines.join("\n") + "\n";

  lines.push("## 바뀐 점", "");
  let any = false;
  for (const b of end.actors) {
    const a = startSnap.actors.find(x => x.id === b.id);
    if (!a) {
      lines.push(`### ${b.name}`, "", "- 기록 시작 뒤에 배정된 캐릭터입니다.", "");
      any = true;
      continue;
    }
    const d = diffActor(a, b);
    if (!d.length) continue;
    any = true;
    lines.push(`### ${b.name} (${b.user})`, "", ...d, "");
  }
  for (const a of startSnap.actors) {
    if (!end.actors.some(x => x.id === a.id)) {
      lines.push(`### ${a.name}`, "", "- 기록이 끝날 때는 배정이 풀려 있었습니다.", "");
      any = true;
    }
  }
  if (!any) lines.push("바뀐 점이 없습니다.", "");

  lines.push("## 끝 상태", "", ...stateTable(end), "", "## 끝 상태 목록", "");
  for (const a of end.actors) lines.push(...fullList(a));
  return lines.join("\n") + "\n";
}
