// Backend giả lập: bám backend thật (Access, CatalogService, ScheduleService, AppointmentService)
// và hợp đồng thiết kế openapi.yaml cho các phần chưa có. CHỈ dùng cho `npm run dev:mock`.
import { addDays, canSendDelayNotice, dayKey, localToIso, MIN, startOfDayIso } from "@/core/datetime";
import { AUDIT_READ_NOISE_ACTIONS, AUDIT_RESULT_LABEL, auditActionLabel, matchAuditActionCodes } from "@/core/audit-labels";
import { NO_SHOW_REASON } from "@/core/labels";
import { scheduleIntervalError, slotDurationError } from "@/core/schedule-rules";
import { isValidClinicDay, type ClinicDayHours } from "@/core/clinic-hours";
import { ACCOUNT_EMAIL, ACCOUNT_PHONE, ACCOUNT_UUID, normalizePhone, PATIENT_ACCOUNT_REASONS } from "@/api/patient-accounts";
import { D1, genSlots, mid, MOCK_GENESIS_HASH, mockAuditEventHash, mockDigest64, mockUsername, persist, syncClearSignals, syncPollSignals, syncPullDb, syncPushDb, syncSendSignal, type DB, type MAvail, type MAppt, type MAudit, type MNotif, type MSlot, type MTicket, type MUser } from "./db";

class P extends Error { constructor(public status: number, public detail: string) { super(detail); } }
const need = (c: unknown, status: number, detail: string) => { if (!c) throw new P(status, detail); };
const res = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const prob = (e: P) => res(e.status, { type: "about:blank", title: "Error", status: e.status, detail: e.detail });

interface Actor { id: string; roles: string[] }
interface Ctx { db: DB; actor: Actor; body: any; query: URLSearchParams; params: string[]; headers: Headers; now: number }
const ACTIVE = ["CONFIRMED", "CHECKED_IN", "IN_PROGRESS"];

const req = (a: Actor, ...roles: string[]) => need(roles.some((r) => a.roles.includes(r)), 403, "Insufficient permission");
const audit = (db: DB, actor: string | null, action: string, resource: string, now: number, result = "SUCCESS") => {
  const prev = db.audit[db.audit.length - 1];
  const chainSeq = (prev?.chainSeq ?? 0) + 1;
  const prevHash = prev?.eventHash ?? MOCK_GENESIS_HASH;
  const actorType: "USER" | "SYSTEM" = actor ? "USER" : "SYSTEM";
  const actorLabel = actor ? null : "clinic-background-worker";
  const id = mid();
  const createdAt = new Date(now).toISOString();
  const correlationId = mid();
  const eventHash = mockAuditEventHash({
    chainSeq, prevHash, id, createdAt, actorType, actorId: actor, actorLabel, action, resourceId: resource, result, correlationId,
  });
  db.audit.push({ id, actorId: actor, actorType, actorLabel, action, resourceId: resource, createdAt, result, correlationId, chainSeq, prevHash, eventHash });
};
const isDoctorOf = (db: DB, a: Actor, doctorId: string) => {
  if (a.roles.includes("ADMINISTRATOR")) return true;
  req(a, "DOCTOR");
  return db.doctors.some((d) => d.id === doctorId && d.userId === a.id);
};
const myDoctorIds = (db: DB, a: Actor) => db.doctors.filter((d) => d.userId === a.id).map((d) => d.id);
const find = <T extends { id: string }>(list: T[], id: string) => { const x = list.find((i) => i.id === id); need(x, 404, "Resource not found"); return x as T; };
const overlap = (aS: string, aE: string, bS: string, bE: string) => Date.parse(aS) < Date.parse(bE) && Date.parse(aE) > Date.parse(bS);
const page = <T,>(list: T[], q: URLSearchParams, def = 20): T[] => {
  const limit = Number(q.get("limit") ?? def), offset = Number(q.get("offset") ?? 0);
  need(Number.isInteger(limit) && limit >= 1 && limit <= 100 && offset >= 0, 400, "Invalid pagination");
  return list.slice(offset, offset + limit);
};
const strip = (a: MAppt) => ({ ...a });
const outPatientAppointment = ({ noShowReason: _reason, ...appointment }: MAppt) => appointment;
const outNotification = ({ sendAt: _sendAt, ...job }: MNotif) => job;
const outTicket = (t: MTicket) => ({ id: t.id, appointmentId: t.appointmentId, position: t.position, status: t.status, doctorId: t.doctorId, patientId: t.patientId, createdAt: t.checkedInAt, queueDate:t.day, version:t.version ?? 0 });
const outRecord = (r: DB["records"][number]) => ({ ...r });
const outSession = (s: DB["sessions"][number]) => ({ id: s.id, appointmentId: s.appointmentId, status: s.status, version: s.version });
const user = (db: DB, id: string) => db.users.find((u) => u.id === id);
const isStaff = (db: DB, account: DB["users"][number]) =>
  account.staff ?? (account.roles.some(role => role !== "PATIENT") || db.doctors.some(doctor => doctor.userId === account.id));
const requireDoctorPaused = (db: DB, id: string) =>
  need(!db.doctors.some(doctor => doctor.userId === id && doctor.active), 409, "Pause doctor scheduling first");

/** Lặp lại yêu cầu cùng Idempotency-Key trả đúng kết quả cũ. */
function idem(c: Ctx, op: string, fn: () => unknown, status = 200): Response {
  const key = c.headers.get("Idempotency-Key");
  need(key, 400, "Invalid request");
  const k = `${c.actor.id}|${op}|${key}`;
  const hash = JSON.stringify([c.params, c.body ?? null]);
  const prev = c.db.idem[k];
  if (prev) {
    need(prev.hash === hash, 409, "Constraint conflict");
    return res(prev.status, prev.body);
  }
  const out = fn();
  const st = out === undefined ? 204 : status;
  c.db.idem[k] = { hash, status: st, body: out };
  return res(st, out);
}

type Handler = (c: Ctx) => Promise<Response | unknown> | Response | unknown;
const routes: [string, RegExp, Handler][] = [];
const on = (method: string, path: string, h: Handler) =>
  routes.push([method, new RegExp("^" + path.replace(/:[a-zA-Z]+/g, "([^/]+)") + "$"), h]);

// ---------- danh tính & danh mục ----------
on("GET", "/clinic/hours", (c) => ({ days: c.db.clinicHours }));
on("PUT", "/clinic/hours", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const days: ClinicDayHours[] = c.body?.days;
  need(Array.isArray(days) && days.length === 7 && days.every(day =>
    day && Number.isInteger(day.dayOfWeek) && day.dayOfWeek >= 1 && day.dayOfWeek <= 7
    && isValidClinicDay(day)) && new Set(days.map(day => day.dayOfWeek)).size === 7, 422, "Invalid clinic hours");
  need(!c.db.avail.some(shift => Date.parse(shift.endAt) > c.now
    && scheduleIntervalError(shift.startAt, shift.endAt, -Infinity, days, c.db.clinicHolidays)),
  409, "Clinic hours conflict with an existing shift");
  c.db.clinicHours = [...days].sort((a, b) => a.dayOfWeek - b.dayOfWeek);
  audit(c.db, c.actor.id, "CLINIC_HOURS_UPDATED", "clinic-hours", c.now);
  return { days: c.db.clinicHours };
});
on("GET", "/clinic/holidays", (c) => c.db.clinicHolidays ?? []);
on("POST", "/clinic/holidays", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const { startDate, endDate, name, closed, opensAt, closesAt } = c.body ?? {};
  need(typeof startDate === "string" && typeof endDate === "string" && startDate <= endDate && typeof name === "string" && name.trim().length > 0, 422, "Invalid clinic holiday");
  const validHours = Boolean(closed) || (typeof opensAt === "string" && typeof closesAt === "string" && opensAt < closesAt);
  need(validHours, 422, "Invalid clinic hours");
  const list = c.db.clinicHolidays ?? (c.db.clinicHolidays = []);
  need(!list.some(h => h.startDate <= endDate && startDate <= h.endDate), 409, "Clinic holiday overlaps an existing holiday");
  const item = { id: mid(), startDate, endDate, name: name.trim(), closed: Boolean(closed), opensAt: closed ? null : opensAt, closesAt: closed ? null : closesAt };
  need(!c.db.avail.some(shift => Date.parse(shift.endAt) > c.now
    && dayKey(shift.startAt) >= startDate && dayKey(shift.startAt) <= endDate
    && scheduleIntervalError(shift.startAt, shift.endAt, -Infinity, c.db.clinicHours, [item])),
  409, "Clinic holiday conflicts with an existing shift");
  list.push(item);
  audit(c.db, c.actor.id, "CLINIC_HOLIDAY_CREATED", item.id, c.now);
  return item;
});
on("DELETE", "/clinic/holidays/:id", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const list = c.db.clinicHolidays ?? [];
  const idx = list.findIndex(h => h.id === c.params[0]);
  need(idx >= 0, 404, "Resource not found");
  const candidate = list[idx];
  const remaining = list.filter((_, i) => i !== idx);
  if (!candidate.closed) {
    need(!c.db.avail.some(shift => Date.parse(shift.endAt) > c.now
      && dayKey(shift.startAt) >= candidate.startDate && dayKey(shift.startAt) <= candidate.endDate
      && scheduleIntervalError(shift.startAt, shift.endAt, -Infinity, c.db.clinicHours, remaining)),
    409, "Clinic hours conflict with an existing shift");
  }
  const [removed] = list.splice(idx, 1);
  audit(c.db, c.actor.id, "CLINIC_HOLIDAY_REMOVED", removed.id, c.now);
  return res(204);
});


const PERSONAL_INFO_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;
const buildProfileResponse = (c: Ctx, u: MUser | undefined) => {
  const updatedAt = u?.personalInfoUpdatedAt ?? null;
  const nextEditMs = updatedAt ? Date.parse(updatedAt) + PERSONAL_INFO_COOLDOWN_MS : 0;
  return {
    id: c.actor.id,
    username: u ? mockUsername(u) : null,
    roles: c.actor.roles,
    displayName: u?.name ?? "",
    email: u?.email ?? null,
    phone: u?.phone ?? null,
    birthDate: u?.birthDate ?? null,
    hometown: u?.hometown ?? null,
    permanentAddress: u?.permanentAddress ?? null,
    personalInfoUpdatedAt: updatedAt,
    personalInfoNextEditAt: updatedAt && nextEditMs > c.now ? new Date(nextEditMs).toISOString() : null,
    active: true,
    patientId: c.actor.roles.includes("PATIENT") ? c.actor.id : null,
    doctorId: c.db.doctors.find(d => d.userId === c.actor.id)?.id ?? null,
  };
};

on("GET", "/me", (c) => ({ id: c.actor.id, roles: c.actor.roles }));
on("GET", "/me/profile", c => buildProfileResponse(c, user(c.db, c.actor.id)));
on("PUT", "/me/profile", (c) => {
  const u = user(c.db, c.actor.id);
  need(u, 404, "Resource not found");
  const rawBirth = typeof c.body?.birthDate === "string" ? c.body.birthDate.trim() : "";
  if (rawBirth) {
    need(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(rawBirth) && rawBirth >= "1900-01-01" && rawBirth <= dayKey(new Date(c.now)), 400, "Invalid birth date");
  }
  const rawHometown = typeof c.body?.hometown === "string" ? c.body.hometown.trim() : "";
  const rawPermanent = typeof c.body?.permanentAddress === "string" ? c.body.permanentAddress.trim() : "";
  need(rawHometown.length <= 255 && rawPermanent.length <= 255, 400, "Invalid request");
  const nextBirth = rawBirth || null;
  const nextHometown = rawHometown || null;
  const nextPermanent = rawPermanent || null;
  const curBirth = u!.birthDate ?? null;
  const curHometown = u!.hometown ?? null;
  const curPermanent = u!.permanentAddress ?? null;
  const anyChange = nextBirth !== curBirth || nextHometown !== curHometown || nextPermanent !== curPermanent;
  if (!anyChange) return buildProfileResponse(c, u);
  const changingExisting =
    (curBirth !== null && nextBirth !== curBirth) ||
    (curHometown !== null && nextHometown !== curHometown) ||
    (curPermanent !== null && nextPermanent !== curPermanent);
  if (changingExisting && u!.personalInfoUpdatedAt) {
    need(c.now >= Date.parse(u!.personalInfoUpdatedAt) + PERSONAL_INFO_COOLDOWN_MS, 409, "Personal profile can only be changed once every 90 days");
  }
  u!.birthDate = nextBirth;
  u!.hometown = nextHometown;
  u!.permanentAddress = nextPermanent;
  if (changingExisting) u!.personalInfoUpdatedAt = new Date(c.now).toISOString();
  audit(c.db, c.actor.id, "PROFILE_UPDATED", c.actor.id, c.now);
  return buildProfileResponse(c, u);
});
on("GET", "/appointments/:id", c => {
  const a=find(c.db.appts,c.params[0]);
  need(a.patientId === c.actor.id || c.actor.roles.some(r => ["RECEPTIONIST","ADMINISTRATOR"].includes(r)) || isDoctorOf(c.db,c.actor,a.doctorId),404,"Resource not found");
  return a.patientId === c.actor.id ? outPatientAppointment(a) : strip(a);
});
on("POST", "/me/contact/otp", (c) => {
  need(typeof c.body?.email === "string" && /^\S+@\S+\.\S+$/.test(c.body.email), 400, "Invalid request");
  audit(c.db, c.actor.id, "CONTACT_OTP_SENT", c.actor.id, c.now);
  return { expiresInSeconds: 300 };
});
on("PUT", "/me/contact", (c) => {
  need(typeof c.body?.email === "string" && /^\S+@\S+\.\S+$/.test(c.body.email), 400, "Invalid request");
  const rawPhone = c.body?.phone;
  let normalizedPhone: string | undefined;
  if (typeof rawPhone === "string" && rawPhone.trim()) {
    const p = normalizePhone(rawPhone);
    need(Boolean(p), 400, "Invalid phone number");
    normalizedPhone = p!;
  }
  const u = user(c.db, c.actor.id);
  if (u) {
    u.email = c.body.email.trim().toLowerCase();
    if (normalizedPhone) u.phone = normalizedPhone;
  }
  audit(c.db, c.actor.id, "CONTACT_UPDATED", c.actor.id, c.now);
  return res(200);
});
on("GET", "/users", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const term = (c.query.get("q") ?? "").trim().toLowerCase();
  need(term.length <= 255, 400, "Invalid search query");
  const role = c.query.get("role");
  const active = c.query.get("active");
  const accounts = c.db.users.filter(account => isStaff(c.db, account)).map(account => ({
    id: account.id, displayName: account.name, active: account.active, roles: account.roles,
    username: mockUsername(account),
    doctorId: c.db.doctors.find(doctor => doctor.userId === account.id)?.id ?? null,
  }));
  return page(accounts.filter(account => (account.displayName.toLowerCase().includes(term)
    || account.username?.toLowerCase().includes(term))
    && (!active || String(account.active) === active)
    && (!role || account.roles.some(value => value === role)
      || (role === "UNASSIGNED" && !account.roles.some(value => value !== "PATIENT"))))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id)), c.query);
});
function patientAccount(c: Ctx) {
  req(c.actor, "ADMINISTRATOR");
  const id = c.params[0].toLowerCase();
  need(ACCOUNT_UUID.test(id), 400, "Invalid request");
  const account = find(c.db.users, id);
  need(id !== c.actor.id && !isStaff(c.db, account)
    && account.roles.length === 1 && account.roles[0] === "PATIENT", 404, "Resource not found");
  return account;
}

on("GET", "/patient-accounts/lookup", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const q = (c.query.get("q") ?? "").trim();
  need(Boolean(q) && q.length <= 254, 400, "Invalid request");
  const isPatientOnly = (account: MUser) =>
    account.id !== c.actor.id && !isStaff(c.db, account)
    && account.roles.length === 1 && account.roles[0] === "PATIENT";
  let matches: MUser[] = [];
  if (ACCOUNT_UUID.test(q)) {
    matches = c.db.users.filter(account => account.id.toLowerCase() === q.toLowerCase() && isPatientOnly(account));
  } else if (ACCOUNT_EMAIL.test(q)) {
    const email = q.toLowerCase();
    matches = c.db.users.filter(account => account.email.toLowerCase() === email && isPatientOnly(account));
  } else if (ACCOUNT_PHONE.test(q)) {
    const phone = normalizePhone(q);
    need(Boolean(phone), 400, "Invalid request");
    matches = c.db.users.filter(account => account.phone && normalizePhone(account.phone) === phone && isPatientOnly(account));
  } else {
    need(false, 400, "Invalid request");
  }
  need(matches.length > 0, 404, "Resource not found");
  need(matches.length === 1, 409, "Multiple accounts match; use exact account ID");
  const account = matches[0];
  audit(c.db, c.actor.id, "PATIENT_ACCOUNT_LOOKUP", account.id, c.now);
  return { id: account.id, displayName: account.name, active: account.active };
});
on("GET", "/patient-accounts/:id", (c) => {
  const account = patientAccount(c);
  audit(c.db, c.actor.id, "PATIENT_ACCOUNT_LOOKUP", account.id, c.now);
  return { id: account.id, displayName: account.name, active: account.active };
});
on("PUT", "/patient-accounts/:id/access", (c) => {
  const { active, reason } = c.body ?? {};
  need(typeof active === "boolean" && PATIENT_ACCOUNT_REASONS.includes(reason), 400, "Invalid request");
  const account = patientAccount(c);
  if (active !== account.active) {
    account.active = active;
    audit(c.db, c.actor.id, `PATIENT_ACCOUNT_${active ? "UNLOCKED" : "LOCKED"}_${reason}`, account.id, c.now);
  }
  return { id: account.id, displayName: account.name, active: account.active };
});

on("POST", "/staff", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const { subject, username, displayName } = c.body ?? {};
  need(typeof subject === "string" && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(subject)
    && typeof username === "string" && username.trim() && typeof displayName === "string" && displayName.trim(), 400, "Invalid request");
  const existing = c.db.users.find(account => (account.subject ?? account.id) === subject.toLowerCase());
  if (existing) {
    need(isStaff(c.db, existing), 409, "Patient account cannot be enrolled as staff");
    return res(201, { id: existing.id });
  }
  const id = mid();
  c.db.users.push({ id, subject: subject.toLowerCase(), username: username.trim(),
    name: displayName.trim(), email: "", roles: [], active: true, staff: true });
  audit(c.db, c.actor.id, "STAFF_CREATED", id, c.now);
  return res(201, { id });
});
on("POST", "/staff/provision", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const { username, displayName, email, temporaryPassword, roles, specialtyIds } = c.body ?? {};
  need(typeof username === "string" && /^[a-z0-9][a-z0-9._-]{2,63}$/i.test(username)
    && typeof displayName === "string" && displayName.trim() && typeof email === "string" && email.includes("@")
    && typeof temporaryPassword === "string" && temporaryPassword.length >= 12 && Array.isArray(specialtyIds), 400, "Invalid request");
  need(Array.isArray(roles) && roles.length && roles.every(role =>
    ["DOCTOR", "RECEPTIONIST", "ADMINISTRATOR", "AUDITOR"].includes(role)), 422, "Invalid roles");
  const doctor = roles.includes("DOCTOR");
  need(doctor === (specialtyIds.length > 0), 422, "Doctor specialties required");
  need(!c.db.users.some(account => mockUsername(account)?.toLowerCase() === username.toLowerCase()
    || account.email.toLowerCase() === email.toLowerCase()), 409, "Staff username or email already exists");
  (specialtyIds as string[]).forEach(id => find(c.db.specialties.filter(item => item.active), id));
  const id = mid();
  c.db.users.push({ id, username: username.toLowerCase(), name: displayName.trim(),
    email, roles: [...new Set(roles)] as never, active: true, staff: true });
  audit(c.db, c.actor.id, "STAFF_CREATED", id, c.now);
  if (doctor) {
    const doctorId = mid();
    c.db.doctors.push({ id: doctorId, userId: id, active: false, specialtyIds: [...new Set<string>(specialtyIds)] });
    audit(c.db, c.actor.id, "DOCTOR_CREATED", doctorId, c.now);
  }
  audit(c.db, c.actor.id, "ROLES_CHANGED", id, c.now);
  return res(201, { id });
});
on("PUT", "/staff/:id", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const account = find(c.db.users.filter(row => isStaff(c.db, row)), c.params[0]);
  const { displayName, active } = c.body ?? {};
  need(typeof displayName === "string" && displayName.trim() && typeof active === "boolean", 400, "Invalid request");
  need(active || account.id !== c.actor.id, 409, "Cannot disable your own account");
  if (!active && account.active) requireDoctorPaused(c.db, account.id);
  account.staff = true;
  account.name = displayName.trim();
  account.active = active;
  audit(c.db, c.actor.id, "STAFF_UPDATED", account.id, c.now);
  return res(200);
});
on("PUT", "/users/:id/roles", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const roles: string[] = c.body?.roles ?? [];
  const u = find(c.db.users.filter(account => isStaff(c.db, account)), c.params[0]);
  need(Array.isArray(roles) && roles.every(r => ["DOCTOR", "RECEPTIONIST", "ADMINISTRATOR", "AUDITOR"].includes(r)
    || (r === "PATIENT" && u.roles.includes("PATIENT"))), 422, "Invalid roles");
  need(c.actor.id !== u.id, 409, "Self role changes are not allowed");
  if (roles.includes("DOCTOR")) need(c.db.doctors.some((d) => d.userId === u.id), 409, "Create doctor profile first");
  else if (u.roles.includes("DOCTOR")) requireDoctorPaused(c.db, u.id);
  u.staff = true;
  u.roles = roles as never;
  audit(c.db, c.actor.id, "ROLES_CHANGED", u.id, c.now);
  return res(200);
});
on("GET", "/specialties", (c) => {
  const all = c.query.get("includeInactive") === "true" && c.actor.roles.includes("ADMINISTRATOR");
  return c.db.specialties
    .filter((s) => all || s.active)
    .sort((a, b) => a.name.localeCompare(b.name));
});
on("POST", "/specialties", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const name = String(c.body?.name ?? "").trim();
  need(name, 422, "Name required");
  need(!c.db.specialties.some((s) => s.name.toLowerCase() === name.toLowerCase()), 409, "Constraint conflict");
  const s = { id: mid(), name, active: true };
  c.db.specialties.push(s);
  audit(c.db, c.actor.id, "SPECIALTY_CREATED", s.id, c.now);
  return res(201, s);
});
on("PUT", "/specialties/:id", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const s = find(c.db.specialties, c.params[0]);
  const name = String(c.body?.name ?? "").trim();
  need(name, 422, "Name required");
  need(!c.db.specialties.some((item) => item.id !== s.id && item.name.toLowerCase() === name.toLowerCase()), 409, "Constraint conflict");
  s.name = name;
  s.active = Boolean(c.body?.active);
  audit(c.db, c.actor.id, "SPECIALTY_UPDATED", s.id, c.now);
  return s;
});
on("GET", "/doctors", (c) =>
  c.db.doctors.flatMap((d) => d.specialtyIds.map((sid) => ({ id: d.id, active: d.active, displayName: user(c.db, d.userId)?.name ?? "", specialtyId: sid }))));
on("POST", "/doctors", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const u = find(c.db.users.filter(account => account.active && isStaff(c.db, account)), String(c.body?.userId));
  const sids: string[] = c.body?.specialtyIds ?? [];
  need(sids.length > 0, 400, "Invalid request");
  need(!c.db.doctors.some((d) => d.userId === u.id), 409, "Constraint conflict");
  sids.forEach((s) => find(c.db.specialties, s));
  const d = { id: mid(), userId: u.id, active: false, specialtyIds: [...new Set(sids)] };
  c.db.doctors.push(d);
  audit(c.db, c.actor.id, "DOCTOR_CREATED", d.id, c.now);
  return res(201, { id: d.id, userId: d.userId, active: false });
});
on("PUT", "/doctors/:id", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const d = find(c.db.doctors, c.params[0]);
  const { active, displayName, specialtyIds } = c.body ?? {};
  need(typeof active === "boolean" && String(displayName ?? "").trim() && Array.isArray(specialtyIds) && specialtyIds.length, 400, "Invalid request");
  if (active) {
    const account = user(c.db, d.userId);
    need(account?.active && account.roles.includes("DOCTOR"), 409, "Doctor account must be active and have the doctor role");
  }
  if (!active)
    need(!c.db.appts.some((a) => a.doctorId === d.id && (["CHECKED_IN", "IN_PROGRESS"].includes(a.status) || (a.status === "CONFIRMED" && Date.parse(a.endAt) > c.now))), 409, "Doctor has active appointments");
  d.active = active;
  d.specialtyIds = [...new Set<string>(specialtyIds)];
  const u = user(c.db, d.userId); if (u) u.name = String(displayName).trim();
  audit(c.db, c.actor.id, "DOCTOR_UPDATED", d.id, c.now);
  return { id: d.id, userId: d.userId, active: d.active };
});

// ---------- lịch làm việc & slot ----------
const doctorGuard = (c: Ctx, id: string) => {
  const doc = find(c.db.doctors, id);
  need(isDoctorOf(c.db, c.actor, id), 403, "Doctor assignment required");
  return doc;
};
const activeDoctorGuard = (c: Ctx, id: string) => {
  const doc = doctorGuard(c, id);
  need(doc.active, 409, "Doctor inactive");
  return doc;
};
on("DELETE", "/availability/:id", c=>{
  const shift=find(c.db.avail,c.params[0]);activeDoctorGuard(c,shift.doctorId);
  need(Date.parse(shift.startAt)>c.now,409,"Past schedules are retained");
  const slots=new Set(c.db.slots.filter(s=>s.availabilityId===shift.id).map(s=>s.id));
  need(!c.db.appts.some(a=>slots.has(a.slotId)),409,"Availability with appointment history cannot be deleted");
  const shiftStart=Date.parse(shift.startAt),shiftEnd=Date.parse(shift.endAt);
  c.db.slots=c.db.slots.filter(s=>s.availabilityId!==shift.id);
  c.db.timeoff=c.db.timeoff.filter(t=>!(t.doctorId===shift.doctorId&&Date.parse(t.startAt)>=shiftStart&&Date.parse(t.endAt)<=shiftEnd));
  c.db.avail=c.db.avail.filter(a=>a.id!==shift.id);
  audit(c.db,c.actor.id,"AVAILABILITY_REMOVED",shift.id,c.now);
  return res(204);
});
on("DELETE", "/time-off/:id", c=>{
  const timeOff=find(c.db.timeoff,c.params[0]);activeDoctorGuard(c,timeOff.doctorId);
  need(Date.parse(timeOff.startAt)>c.now,409,"Past schedules are retained");
  c.db.timeoff=c.db.timeoff.filter(t=>t.id!==timeOff.id);
  audit(c.db,c.actor.id,"TIME_OFF_REMOVED",timeOff.id,c.now);
  return res(204);
});
on("GET", "/doctors/:id/availability", (c) => { doctorGuard(c, c.params[0]); return c.db.avail.filter((a) => a.doctorId === c.params[0]).sort((a, b) => a.startAt.localeCompare(b.startAt)); });
on("GET", "/doctors/:id/time-off", (c) => { doctorGuard(c, c.params[0]); return c.db.timeoff.filter((a) => a.doctorId === c.params[0]).sort((a, b) => a.startAt.localeCompare(b.startAt)); });
on("POST", "/doctors/:id/availability", (c) => {
  activeDoctorGuard(c, c.params[0]);
  const { startAt, endAt, slotMinutes, mode } = c.body ?? {};
  need(startAt && endAt && Date.parse(startAt) < Date.parse(endAt) && Number.isInteger(slotMinutes) && slotMinutes >= 1 && slotMinutes <= 540 && ["IN_PERSON", "REMOTE"].includes(mode), 400, "Invalid request");
  need(Date.parse(startAt) > c.now, 422, "Availability must be in the future");
  const issue=scheduleIntervalError(startAt,endAt,c.now,c.db.clinicHours,c.db.clinicHolidays)||slotDurationError(startAt,endAt,slotMinutes);
  need(!issue,422,issue);
  need(!c.db.avail.some((a) => a.doctorId === c.params[0] && overlap(a.startAt, a.endAt, startAt, endAt)), 409, "Overlapping availability");
  const a = { id: mid(), doctorId: c.params[0], startAt: new Date(startAt).toISOString(), endAt: new Date(endAt).toISOString(), slotMinutes, mode };
  c.db.avail.push(a);
  c.db.slots.push(...genSlots(a));
  audit(c.db, c.actor.id, "AVAILABILITY_CREATED", a.id, c.now);
  return res(201, a);
});
on("POST", "/doctors/:id/time-off", (c) => {
  activeDoctorGuard(c, c.params[0]);
  const { startAt, endAt } = c.body ?? {};
  need(startAt && endAt && Date.parse(startAt) < Date.parse(endAt), 400, "Invalid request");
  const issue=scheduleIntervalError(startAt,endAt,c.now,c.db.clinicHours,c.db.clinicHolidays);
  need(!issue,422,issue);
  need(!c.db.timeoff.some((t) => t.doctorId === c.params[0] && overlap(t.startAt, t.endAt, startAt, endAt)), 409, "Overlapping time off");
  need(!c.db.appts.some((a) => a.doctorId === c.params[0] && ACTIVE.includes(a.status) && overlap(a.startAt, a.endAt, startAt, endAt)), 409, "Time off conflicts with appointments");
  const t = { id: mid(), doctorId: c.params[0], startAt: new Date(startAt).toISOString(), endAt: new Date(endAt).toISOString() };
  c.db.timeoff.push(t);
  audit(c.db, c.actor.id, "TIME_OFF_CREATED", t.id, c.now);
  return res(201, t);
});
const slotFree = (db: DB, s: DB["slots"][number], ignoreAppt?: string) =>
  !db.timeoff.some((t) => t.doctorId === s.doctorId && overlap(t.startAt, t.endAt, s.startAt, s.endAt)) &&
  !db.appts.some((a) => a.id !== ignoreAppt && a.doctorId === s.doctorId && ACTIVE.includes(a.status) && overlap(a.startAt, a.endAt, s.startAt, s.endAt));
on("GET", "/slots", (c) => {
  const date = c.query.get("date");
  need(date && /^\d{4}-\d{2}-\d{2}$/.test(date), 400, "Invalid request");
  const doctorId = c.query.get("doctorId"), spec = c.query.get("specialtyId"), mode = c.query.get("mode");
  return c.db.slots
    .filter((s) => dayKey(s.startAt) === date && Date.parse(s.startAt) > c.now && (!doctorId || s.doctorId === doctorId) && (!mode || s.mode === mode))
    .filter((s) => c.db.doctors.find((d) => d.id === s.doctorId)?.active)
    .filter((s) => !spec || c.db.doctors.find((d) => d.id === s.doctorId)?.specialtyIds.includes(spec))
    .filter((s) => slotFree(c.db, s))
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
});

// ---------- lịch hẹn ----------
const notify = (c: Ctx, a: MAppt, eventType: string, estimatedStartAt: string | null = null) => {
  const job = { id: mid(), appointmentId: a.id, appointmentVersion: a.version, eventType, status: "PENDING", attempts: 0,
    lastError: null, dueAt: new Date(c.now).toISOString(), estimatedStartAt, sendAt: c.now + 2500 };
  c.db.notifs.push(job);
  return outNotification(job);
};
const patientOnly = (c: Ctx) => { req(c.actor, "PATIENT"); return c.actor.id; };
on("GET", "/appointments", (c) => {
  const a = c.actor;
  let rows = c.db.appts;
  if (a.roles.includes("RECEPTIONIST") || a.roles.includes("ADMINISTRATOR")) rows = c.db.appts;
  else if (a.roles.includes("DOCTOR")) rows = c.db.appts.filter((x) => myDoctorIds(c.db, a).includes(x.doctorId));
  else rows = c.db.appts.filter((x) => x.patientId === a.id);
  return page([...rows].sort((x, y) => x.startAt.localeCompare(y.startAt) || x.id.localeCompare(y.id)), c.query)
    .map((appointment) => appointment.patientId === a.id ? outPatientAppointment(appointment) : strip(appointment));
});
on("POST", "/appointments", (c) => {
  const pid = patientOnly(c);
  return idem(c, "book", () => {
    const slot = find(c.db.slots, String(c.body?.slotId));
    need(Date.parse(slot.startAt) > c.now, 409, "Slot is no longer in the future");
    need(c.db.doctors.find((d) => d.id === slot.doctorId)?.active, 409, "Doctor inactive");
    need(
      !c.db.timeoff.some((t) => t.doctorId === slot.doctorId && overlap(t.startAt, t.endAt, slot.startAt, slot.endAt)),
      409,
      "Doctor is unavailable",
    );
    need(
      !c.db.appts.some((a) => a.doctorId === slot.doctorId && ACTIVE.includes(a.status) && overlap(a.startAt, a.endAt, slot.startAt, slot.endAt)) &&
      !c.db.appts.some((a) => a.patientId === pid && ACTIVE.includes(a.status) && overlap(a.startAt, a.endAt, slot.startAt, slot.endAt)),
      409,
      "Doctor or patient already booked",
    );
    const a: MAppt = { id: mid(), patientId: pid, doctorId: slot.doctorId, slotId: slot.id, startAt: slot.startAt, endAt: slot.endAt, mode: slot.mode, status: "CONFIRMED", version: 0, cancellationReason: null, encounterId: null };
    c.db.appts.push(a);
    notify(c, a, "BOOKED");
    audit(c.db, pid, "APPOINTMENT_BOOKED", a.id, c.now);
    return strip(a);
  }, 201);
});
const own = (c: Ctx, id: string) => { const pid = patientOnly(c); const a = find(c.db.appts, id); need(a.patientId === pid, 404, "Resource not found"); return a; };
const editable = (c: Ctx, a: MAppt) => {
  need(a.status === "CONFIRMED", 409, "Appointment is not CONFIRMED");
  need(c.body?.version === a.version, 409, "Stale appointment version");
  need(Date.parse(a.startAt) - c.now >= 120 * MIN, 409, "Changes require at least two hours notice");
};
on("POST", "/appointments/:id/reschedule", (c) => idem(c, "reschedule", () => {
  const a = own(c, c.params[0]); editable(c, a);
  const s = find(c.db.slots, String(c.body?.slotId));
  need(s.id !== a.slotId, 409, "Appointment already uses this slot");
  need(Date.parse(s.startAt) > c.now, 409, "Slot is no longer in the future");
  need(s.doctorId === a.doctorId && s.mode === a.mode, 409, "Slot is outside availability");
  need(
    !c.db.timeoff.some((t) => t.doctorId === s.doctorId && overlap(t.startAt, t.endAt, s.startAt, s.endAt)),
    409,
    "Doctor is unavailable",
  );
  need(
    !c.db.appts.some((x) => x.id !== a.id && x.doctorId === s.doctorId && ACTIVE.includes(x.status) && overlap(x.startAt, x.endAt, s.startAt, s.endAt)) &&
    !c.db.appts.some((x) => x.id !== a.id && x.patientId === a.patientId && ACTIVE.includes(x.status) && overlap(x.startAt, x.endAt, s.startAt, s.endAt)),
    409,
    "Doctor or patient already booked",
  );
  Object.assign(a, { slotId: s.id, startAt: s.startAt, endAt: s.endAt, version: a.version + 1 });
  notify(c, a, "RESCHEDULED"); audit(c.db, a.patientId, "APPOINTMENT_RESCHEDULED", a.id, c.now);
  return strip(a);
}));
on("POST", "/appointments/:id/cancel", (c) => idem(c, "cancel", () => {
  const a = own(c, c.params[0]); editable(c, a);
  const reason = String(c.body?.reason ?? "").trim();
  need(reason && reason.length <= 1000, 422, "Cancellation reason required");
  Object.assign(a, { status: "CANCELLED", cancellationReason: reason, version: a.version + 1 });
  notify(c, a, "CANCELLED"); audit(c.db, a.patientId, "APPOINTMENT_CANCELLED", a.id, c.now);
  return strip(a);
}));

on("POST", "/appointments/:id/delay-notice", (c) => {
  req(c.actor, "RECEPTIONIST");
  return idem(c, "delay-notice", () => {
    const a = find(c.db.appts, c.params[0]);
    const { version, estimatedStartAt } = c.body ?? {};
    need(Number.isInteger(version) && version >= 0, 400, "Invalid request");
    need(version === a.version, 409, "Concurrent modification; retry request");
    need(canSendDelayNotice(a, c.now), 409, "Appointment cannot receive a delay notice");
    if (estimatedStartAt != null) {
      const estimate = typeof estimatedStartAt === "string" ? Date.parse(estimatedStartAt) : NaN;
      need(estimate > Math.max(c.now, Date.parse(a.startAt)) && dayKey(estimatedStartAt) === dayKey(a.startAt),
        422, "Invalid estimated appointment time");
    }
    need(!c.db.notifs.some(job => job.appointmentId === a.id && job.appointmentVersion === a.version &&
      job.eventType === "DELAY_NOTICE"), 409, "Delay notice already queued");
    const job = notify(c, a, "DELAY_NOTICE", estimatedStartAt);
    audit(c.db, c.actor.id, "APPOINTMENT_DELAY_NOTICE_QUEUED", a.id, c.now);
    return job;
  });
});

// ---------- check-in & hàng đợi ----------
on("POST", "/appointments/:id/check-in", (c) => idem(c, "checkin", () => {
  req(c.actor, "RECEPTIONIST");
  const a = find(c.db.appts, c.params[0]);
  const existing = c.db.tickets.find((t) => t.appointmentId === a.id);
  if (existing) return outTicket(existing);
  need(a.mode === "IN_PERSON" && a.status === "CONFIRMED", 409, "Constraint conflict");
  const s = Date.parse(a.startAt);
  need(c.now >= s - 15 * MIN && c.now < s + 15 * MIN, 409, "Constraint conflict");
  const day = dayKey(a.startAt);
  const pos = Math.max(0, ...c.db.tickets.filter((t) => t.doctorId === a.doctorId && t.day === day).map((t) => t.position)) + 1;
  const t: MTicket = { id: mid(), appointmentId: a.id, doctorId: a.doctorId, patientId: a.patientId, position: pos, status: "WAITING", checkedInAt: new Date(c.now).toISOString(), day };
  c.db.tickets.push(t);
  Object.assign(a, { status: "CHECKED_IN", version: a.version + 1 });
  audit(c.db, c.actor.id, "CHECKED_IN", a.id, c.now);
  return outTicket(t);
}));
on("GET", "/doctors/:id/queue", (c) => {
  req(c.actor, "RECEPTIONIST", "ADMINISTRATOR", "DOCTOR");
  const date = c.query.get("date"), doctorId = c.params[0], status = null;
  need(date,400,"Invalid request");
  const mine = c.actor.roles.includes("DOCTOR") && !c.actor.roles.includes("ADMINISTRATOR") && !c.actor.roles.includes("RECEPTIONIST") ? myDoctorIds(c.db, c.actor) : null;
  if (mine && doctorId) need(mine.includes(doctorId), 403, "Doctor assignment required");
  return c.db.tickets
    .filter((t) => (!date || t.day === date) && (!doctorId || t.doctorId === doctorId) && (!status || t.status === status) && (!mine || mine.includes(t.doctorId)))
    .sort((a, b) => a.position - b.position).map(outTicket);
});
on("POST", "/doctors/:id/queue/next", (c) => idem(c, "callnext", () => {
  need(isDoctorOf(c.db, c.actor, c.params[0]), 403, "Doctor assignment required");
  const day = c.query.get("date");
  need(day,400,"Invalid request");
  need(!c.db.tickets.some(t => t.doctorId === c.params[0] && t.day === day && ["CALLED","IN_SERVICE"].includes(t.status)),409,"Constraint conflict");
  const t = c.db.tickets.filter((x) => x.doctorId === c.params[0] && x.day === day && x.status === "WAITING").sort((a, b) => a.position - b.position)[0];
  if (!t) return undefined;
  t.status = "CALLED"; t.version=(t.version ?? 0)+1;
  audit(c.db, c.actor.id, "QUEUE_CALLED", t.id, c.now);
  return outTicket(t);
}));
on("POST", "/queue-tickets/:id/skip", (c) => {
  req(c.actor, "RECEPTIONIST");
  const t = find(c.db.tickets, c.params[0]);
  need(String(c.body?.reason ?? "").trim(), 400, "Invalid request");
  need(c.body?.version === (t.version ?? 0),409,"Concurrent modification; retry request");
  need(t.status === "CALLED", 409, "Constraint conflict");
  t.position = Math.max(...c.db.tickets.filter((x) => x.doctorId === t.doctorId && x.day === t.day).map((x) => x.position)) + 1;
  t.status = "WAITING"; t.version=(t.version ?? 0)+1;
  audit(c.db, c.actor.id, "QUEUE_SKIPPED", t.id, c.now);
  return outTicket(t);
});

// ---------- tiến trình lần khám ----------
on("POST", "/appointments/:id/progress", (c) => idem(c, "progress", () => {
  const a = find(c.db.appts, c.params[0]);
  const { targetStatus, version, noShowReason, sendRebookingEmail } = c.body ?? {};
  need(["IN_PROGRESS", "COMPLETED", "NO_SHOW"].includes(targetStatus) && Number.isInteger(version), 400, "Invalid request");
  need(noShowReason == null || (typeof noShowReason === "string" && Object.prototype.hasOwnProperty.call(NO_SHOW_REASON, noShowReason)), 400, "Invalid request");
  need(sendRebookingEmail == null || typeof sendRebookingEmail === "boolean", 400, "Invalid request");
  need(targetStatus === "NO_SHOW" || (noShowReason == null && !sendRebookingEmail), 422, "Follow-up fields require NO_SHOW");
  need(version === a.version, 409, "Concurrent modification; retry request");
  if (targetStatus === "NO_SHOW") {
    need(a.status === "CONFIRMED" && c.now >= Date.parse(a.startAt) + 15 * MIN, 409, "Constraint conflict");
    if (a.mode === "IN_PERSON") req(c.actor, "RECEPTIONIST");
    else need(isDoctorOf(c.db, c.actor, a.doctorId), 403, "Doctor assignment required");
    a.status = "NO_SHOW";
    a.noShowReason = noShowReason ?? null;
    const session = c.db.sessions.find((s) => s.appointmentId === a.id && ["CREATED", "WAITING"].includes(s.status));
    if (session) Object.assign(session, { status: "CANCELLED", version: session.version + 1, patientAdmitted: false });
  } else {
    need(isDoctorOf(c.db, c.actor, a.doctorId), 403, "Doctor assignment required");
    if (targetStatus === "IN_PROGRESS") {
      need(a.mode === "IN_PERSON" && a.status === "CHECKED_IN", 409, "Constraint conflict");
      need(!c.db.sessions.some((s) => ["ACTIVE", "RECONNECTING"].includes(s.status) && c.db.appts.find((x) => x.id === s.appointmentId)?.doctorId === a.doctorId), 409, "Finish the active remote session first");
      const t = c.db.tickets.find((x) => x.appointmentId === a.id);
      need(t?.status === "CALLED", 409, "Constraint conflict");
      t!.status = "IN_SERVICE";
      a.status = "IN_PROGRESS";
      a.encounterId = a.encounterId ?? mid();
    } else {
      need(a.status === "IN_PROGRESS" && a.encounterId, 409, "Constraint conflict");
      need(c.db.records.some((r) => r.encounterId === a.encounterId && r.status === "FINAL"), 422, "FINAL record required");
      if (a.mode === "REMOTE") need(c.db.sessions.find((s) => s.appointmentId === a.id)?.status === "ENDED", 422, "Ended session required");
      a.status = "COMPLETED";
      const t = c.db.tickets.find((x) => x.appointmentId === a.id); if (t) t.status = "DONE";
    }
  }
  a.version++;
  if (targetStatus === "NO_SHOW" && sendRebookingEmail) notify(c, a, "NO_SHOW_REBOOKING");
  audit(c.db, c.actor.id, "APPOINTMENT_" + targetStatus, a.id, c.now);
  return strip(a);
}));

// ---------- hồ sơ & đơn thuốc ----------
const encounterAppt = (c: Ctx, enc: string) => c.db.appts.find((a) => a.encounterId === enc);
const doctorOfEncounter = (c: Ctx, enc: string) => { const a = encounterAppt(c, enc); need(a, 404, "Resource not found"); need(isDoctorOf(c.db, c.actor, a!.doctorId) && !c.actor.roles.includes("ADMINISTRATOR"), 403, "Doctor assignment required"); return a!; };
on("GET", "/patients/:id/records", (c) => {
  const pid = c.params[0];
  let rows = c.db.records.filter((r) => r.patientId === pid);
  if (c.actor.roles.includes("PATIENT") && c.actor.id === pid) rows = rows.filter((r) => r.status === "FINAL");
  else {
    req(c.actor, "DOCTOR");
    const mine = myDoctorIds(c.db, c.actor);
    need(c.db.appts.some((a) => a.patientId === pid && mine.includes(a.doctorId)), 403, "Doctor assignment required");
    rows = rows.filter((r) => r.status === "FINAL");
  }
  audit(c.db, c.actor.id, "PATIENT_RECORDS_READ", pid, c.now);
  return page(rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), c.query, 100).map((r) => {
    const a = c.db.appts.find((x) => x.encounterId === r.encounterId || x.id === r.appointmentId);
    return { ...outRecord(r), ...(a ? { startAt: a.startAt } : {}) };
  });
});
on("PUT", "/encounters/:id/record", (c) => {
  const a = doctorOfEncounter(c, c.params[0]);
  need(a.status === "IN_PROGRESS", 409, "Encounter is complete");
  const { version, content, status } = c.body ?? {};
  need(typeof content === "string" && content.length > 0 && ["DRAFT", "FINAL"].includes(status) && Number.isInteger(version), 400, "Invalid request");
  const cur = c.db.records.filter((r) => r.encounterId === c.params[0]).sort((x, y) => y.version - x.version)[0];
  need(!cur || cur.status === "DRAFT", 409, "FINAL record is immutable");
  need((cur?.version ?? 0) === version, 409, "Concurrent modification; retry request");
  const iso = new Date(c.now).toISOString();
  if (cur) Object.assign(cur, { content, status, version: cur.version + 1, updatedAt: iso });
  else c.db.records.push({ id: mid(), encounterId: c.params[0], appointmentId: a.id, patientId: a.patientId, doctorId: a.doctorId, version: 1, status, content, createdAt: iso, updatedAt: iso, supersedesId: null, amendmentReason: null });
  const out = c.db.records.find((r) => r.encounterId === c.params[0] && r.supersedesId === null)!;
  audit(c.db, c.actor.id, status === "FINAL" ? "RECORD_FINAL" : "RECORD_DRAFT", out.id, c.now);
  return outRecord(out);
});
on("POST", "/records/:id/amendments", (c) => {
  const base = find(c.db.records, c.params[0]);
  doctorOfEncounter(c, base.encounterId);
  const { content, reason, version } = c.body ?? {};
  need(content && reason && Number.isInteger(version), 400, "Invalid request");
  const latest = c.db.records.filter((r) => r.encounterId === base.encounterId && r.status === "FINAL").sort((x, y) => y.version - x.version)[0];
  need(latest && latest.version === version && latest.id === base.id, 409, "Concurrent modification; retry request");
  const iso = new Date(c.now).toISOString();
  const r = { ...latest, id: mid(), version: latest.version + 1, content, status: "FINAL", createdAt: iso, updatedAt: iso, supersedesId: latest.id, amendmentReason: String(reason) };
  c.db.records.push(r);
  audit(c.db, c.actor.id, "RECORD_AMENDED", r.id, c.now);
  return res(201, outRecord(r));
});
const validItem = (i: any) => ["medicineName", "doseText", "route", "frequency", "durationText"].every((k) => typeof i?.[k] === "string" && i[k].trim());
on("POST", "/encounters/:id/prescriptions", (c) => {
  const a = doctorOfEncounter(c, c.params[0]);
  need(a.status === "IN_PROGRESS", 409, "Encounter is complete");
  const items = c.body?.items;
  need(Array.isArray(items) && items.every((i: unknown) => typeof i === "object"), 400, "Invalid request");
  let rx = c.db.rx.find((r) => r.encounterId === c.params[0] && r.status === "DRAFT");
  need(!c.db.rx.some((r) => r.encounterId === c.params[0] && r.status === "ISSUED"), 409, "Constraint conflict");
  const existed = Boolean(rx);
  if (rx) Object.assign(rx, { items, version: rx.version + 1 });
  else { rx = { id: mid(), encounterId: c.params[0], patientId: a.patientId, doctorId: a.doctorId, status: "DRAFT", version: 1, items }; c.db.rx.push(rx); }
  audit(c.db, c.actor.id, existed ? "PRESCRIPTION_UPDATED" : "PRESCRIPTION_CREATED", rx.id, c.now);
  return res(201, rx);
});
on("POST", "/prescriptions/:id/issue", (c) => idem(c, "issue", () => {
  const rx = find(c.db.rx, c.params[0]);
  const a = doctorOfEncounter(c, rx.encounterId);
  need(a.status === "IN_PROGRESS", 409, "Encounter is complete");
  if (rx.status === "ISSUED") return rx;
  need(c.body?.version === rx.version, 409, "Concurrent modification; retry request");
  need(rx.items.length > 0 && rx.items.every(validItem), 422, "Prescription items incomplete");
  Object.assign(rx, { status: "ISSUED", version: rx.version + 1, issuedAt: new Date(c.now).toISOString() });
  audit(c.db, c.actor.id, "PRESCRIPTION_ISSUED", rx.id, c.now);
  return rx;
}));
on("GET", "/patients/:id/prescriptions", (c) => {
  const pid = c.params[0];
  if (!(c.actor.roles.includes("PATIENT") && c.actor.id === pid)) {
    req(c.actor, "DOCTOR");
    need(c.db.appts.some((a) => a.patientId === pid && myDoctorIds(c.db, c.actor).includes(a.doctorId)), 403, "Doctor assignment required");
  }
  audit(c.db, c.actor.id, "PATIENT_PRESCRIPTIONS_READ", pid, c.now);
  const rxRows = c.db.rx
    .filter((r) => r.patientId === pid && r.status === "ISSUED")
    .sort((a, b) => (b.issuedAt ?? "").localeCompare(a.issuedAt ?? "") || a.id.localeCompare(b.id));
  return page(rxRows, c.query, 100);
});

// ---------- khám từ xa ----------
on("GET", "/appointments/:id/telehealth-session", (c) => {
  const a = find(c.db.appts, c.params[0]);
  need(a.patientId === c.actor.id || isDoctorOf(c.db, c.actor, a.doctorId), 404, "Not found");
  const room = c.db.sessions.find((s) => s.appointmentId === a.id);
  if (!room) throw new P(404, "Not found");
  return outSession(room);
});
on("POST", "/appointments/:id/telehealth-session", (c) => idem(c, "prepare", () => {
  const a = find(c.db.appts, c.params[0]);
  need(a.patientId === c.actor.id || isDoctorOf(c.db, c.actor, a.doctorId), 403, "Insufficient permission");
  need(a.mode === "REMOTE" && ["CONFIRMED", "IN_PROGRESS"].includes(a.status), 409, "Constraint conflict");
  let s = c.db.sessions.find((x) => x.appointmentId === a.id);
  if (!s) { s = { id: mid(), appointmentId: a.id, status: "CREATED", version: 0, patientAdmitted: false }; c.db.sessions.push(s); }
  return outSession(s);
}));
const sess = (c: Ctx) => { const s = find(c.db.sessions, c.params[0]); return { s, a: find(c.db.appts, s.appointmentId) }; };
on("POST", "/telehealth-sessions/:id/join", (c) => {
  need(typeof c.body?.consent === "boolean", 400, "Invalid request");
  const { s, a } = sess(c);
  need(!["ENDED", "CANCELLED"].includes(s.status), 409, "Constraint conflict");
  const start = Date.parse(a.startAt);
  if (c.actor.id === a.patientId) {
    need(c.body.consent === true,422,"Patient consent required");
    if (s.status === "CREATED") {
      need(c.now >= start - 10 * MIN && c.now < start + 15 * MIN, 409, "Constraint conflict");
      s.status = "WAITING"; s.patientAdmitted = true; s.version++;
    }
  } else {
    need(isDoctorOf(c.db, c.actor, a.doctorId), 403, "Doctor assignment required");
    need(["ACTIVE", "RECONNECTING"].includes(s.status), 409, "Constraint conflict");
  }
  audit(c.db, c.actor.id, "TELEHEALTH_JOINED", s.id, c.now);
  return { sessionId: s.id, token: "mock-room-token-" + mid(), expiresAt: new Date(c.now + 5 * MIN).toISOString(), signalingUrl:`/api/telehealth-sessions/${s.id}/signals` };
});
on("POST", "/telehealth-sessions/:id/start", (c) => {
  const { s, a } = sess(c);
  need(isDoctorOf(c.db, c.actor, a.doctorId), 403, "Doctor assignment required");
  need(c.body?.version === s.version, 409, "Concurrent modification; retry request");
  const start = Date.parse(a.startAt);
  need(s.status === "WAITING" && s.patientAdmitted && a.status === "CONFIRMED" && c.now >= start && c.now < start + 15 * MIN, 409, "Constraint conflict");
  need(!c.db.sessions.some((x) => ["ACTIVE", "RECONNECTING"].includes(x.status) && c.db.appts.find((ap) => ap.id === x.appointmentId)?.doctorId === a.doctorId), 409, "Finish the active remote session first");
  need(!c.db.tickets.some((t) => t.doctorId === a.doctorId && t.status === "IN_SERVICE"), 409, "Finish the active in-person consultation first");
  s.status = "ACTIVE"; s.version++;
  a.status = "IN_PROGRESS"; a.version++; a.encounterId = a.encounterId ?? mid();
  audit(c.db, c.actor.id, "TELEHEALTH_STARTED", s.id, c.now);
  return outSession(s);
});
on("POST", "/telehealth-sessions/:id/end", async (c) => {
  const { s, a } = sess(c);
  need(isDoctorOf(c.db, c.actor, a.doctorId), 403, "Doctor assignment required");
  need(c.body?.version === s.version, 409, "Concurrent modification; retry request");
  need(["ACTIVE", "RECONNECTING"].includes(s.status), 409, "Constraint conflict");
  s.status = "ENDED"; s.version++;
  audit(c.db, c.actor.id, "TELEHEALTH_ENDED", s.id, c.now);
  await syncClearSignals(s.id);
  return outSession(s);
});

on("POST", "/telehealth-sessions/:id/connection", (c) => {
  const { s, a } = sess(c);
  need(a.patientId === c.actor.id || isDoctorOf(c.db, c.actor, a.doctorId), 403, "Insufficient permission");
  const roomToken = c.headers.get("X-Room-Token");
  need(Boolean(roomToken && roomToken.startsWith("mock-room-token-")), 403, "Invalid or expired room token");
  need(c.body?.version === s.version, 409, "Concurrent modification; retry request");
  const state = c.body?.state;
  need(["ACTIVE", "RECONNECTING"].includes(s.status) && (state === "ACTIVE" || state === "RECONNECTING"), 409, "Invalid connection transition");
  s.status = state;
  s.version++;
  audit(c.db, c.actor.id, "TELEHEALTH_" + state, s.id, c.now);
  return outSession(s);
});

on("POST", "/telehealth-sessions/:id/signals", async (c) => {
  const { s, a } = sess(c);
  need(a.patientId === c.actor.id || isDoctorOf(c.db, c.actor, a.doctorId), 403, "Insufficient permission");
  const roomToken = c.headers.get("X-Room-Token");
  need(Boolean(roomToken && roomToken.startsWith("mock-room-token-")), 403, "Invalid or expired room token");
  need(["ACTIVE", "RECONNECTING"].includes(s.status), 409, "Session is not active");
  const kind = c.body?.kind;
  const payload = c.body?.payload;
  need(
    (kind === "OFFER" || kind === "ANSWER" || kind === "ICE") &&
      typeof payload === "string" &&
      payload.trim().length > 0 &&
      payload.length <= 65536,
    422,
    "Invalid signaling message",
  );
  await syncSendSignal({ sessionId: s.id, senderId: c.actor.id, kind, payload });
  return { accepted: true };
});

on("GET", "/telehealth-sessions/:id/signals", async (c) => {
  const { s, a } = sess(c);
  need(a.patientId === c.actor.id || isDoctorOf(c.db, c.actor, a.doctorId), 403, "Insufficient permission");
  const roomToken = c.headers.get("X-Room-Token");
  need(Boolean(roomToken && roomToken.startsWith("mock-room-token-")), 403, "Invalid or expired room token");
  need(["ACTIVE", "RECONNECTING"].includes(s.status), 409, "Session is not active");
  const after = Number(c.query.get("after") ?? 0);
  need(Number.isFinite(after) && after >= 0, 400, "Invalid signal cursor");
  return syncPollSignals(s.id, c.actor.id, after);
});


on("GET", "/telehealth-sessions/:id", c => {
  const {s,a}=sess(c); need(a.patientId === c.actor.id || isDoctorOf(c.db,c.actor,a.doctorId),404,"Resource not found"); return outSession(s);
});
on("GET", "/encounters/:id/record", c => {
  const a=encounterAppt(c,c.params[0]); need(a,404,"Resource not found");
  const own=a!.patientId === c.actor.id;
  need(own || isDoctorOf(c.db,c.actor,a!.doctorId),404,"Resource not found");
  const r=c.db.records.filter(r => r.encounterId === c.params[0] && (!own || r.status === "FINAL")).sort((a,b)=>b.version-a.version)[0];
  need(r,404,"Resource not found"); return outRecord(r);
});
on("GET", "/encounters/:id/prescriptions", c => {
  const a=encounterAppt(c,c.params[0]); need(a,404,"Resource not found");
  const own=a!.patientId === c.actor.id;
  need(own || isDoctorOf(c.db,c.actor,a!.doctorId),404,"Resource not found");
  return c.db.rx.filter(r => r.encounterId === c.params[0] && (!own || r.status === "ISSUED"));
});
on("PUT", "/prescriptions/:id", c => {
  const rx=find(c.db.rx,c.params[0]); doctorOfEncounter(c,rx.encounterId);
  need(rx.status === "DRAFT" && c.body?.version === rx.version,409,"Concurrent modification; retry request");
  need(Array.isArray(c.body?.items) && c.body.items.every(validItem),400,"Invalid request");
  Object.assign(rx,{items:c.body.items,version:rx.version+1}); return rx;
});
// ---------- thông báo & kiểm toán ----------
on("GET", "/notification-jobs", (c) => {
  req(c.actor, "RECEPTIONIST", "ADMINISTRATOR");
  return [...c.db.notifs].sort((a, b) => b.dueAt.localeCompare(a.dueAt)).slice(0, 100).map(outNotification);
});
const MOCK_ACCESS_CONTROL = (action: string) =>
  ["ROLES_CHANGED", "STAFF_CREATED", "STAFF_UPDATED", "PATIENT_ACCOUNT_LOOKUP"].includes(action) ||
  action.startsWith("PATIENT_ACCOUNT_LOCKED_") ||
  action.startsWith("PATIENT_ACCOUNT_UNLOCKED_");

function matchAuditCategory(category: string, action: string): boolean {
  switch (category) {
    case "ACCESS_CONTROL": return MOCK_ACCESS_CONTROL(action);
    case "CLINICAL":
      return action.startsWith("RECORD_") || action.startsWith("PRESCRIPTION_") ||
        ["PATIENT_RECORDS_READ", "ENCOUNTER_PRESCRIPTIONS_READ", "PATIENT_PRESCRIPTIONS_READ", "PRESCRIPTION_LIST_READ"].includes(action);
    case "APPOINTMENT": return action.startsWith("APPOINTMENT_") || action.startsWith("QUEUE_");
    case "TELEHEALTH": return action.startsWith("TELEHEALTH_");
    case "CATALOG":
      return action.startsWith("DOCTOR_") || action.startsWith("SPECIALTY_") || action.startsWith("CLINIC_") ||
        action.startsWith("AVAILABILITY_") || action.startsWith("TIME_OFF_");
    case "NOTIFICATION": return action.startsWith("NOTIFICATION_");
    case "AUDIT": return action.startsWith("AUDIT_");
    default: throw new P(400, "Invalid audit filter");
  }
}

function mockSafeActorLabel(db: DB, e: MAudit): string {
  const actorType = e.actorType ?? (e.actorId ? "USER" : "SYSTEM");
  if (actorType === "SYSTEM" || !e.actorId) return e.actorLabel || "clinic-background-worker";
  if (e.actorLabel && !e.actorLabel.includes("@")) return e.actorLabel;
  const u = db.users.find((x) => x.id === e.actorId);
  const uname = u ? mockUsername(u) : null;
  if (uname && !uname.includes("@")) return uname;
  return `${u && isStaff(db, u) ? "staff" : "user"}-${e.actorId.slice(-8)}`;
}

function outAudit(db: DB, e: MAudit) {
  const actorType = e.actorType ?? (e.actorId ? "USER" : "SYSTEM");
  return {
    ...e,
    actorType,
    actorLabel: mockSafeActorLabel(db, e),
  };
}

function filterAuditRows(db: DB, q: URLSearchParams): MAudit[] {
  const actorId = q.get("actorId");
  const resourceId = q.get("resourceId")?.trim() || null;
  const from = q.get("from");
  const to = q.get("to");
  const result = q.get("result")?.trim().toUpperCase() || null;
  const action = q.get("action")?.trim() || null;
  const category = q.get("category")?.trim().toUpperCase() || null;
  const actorType = q.get("actorType")?.trim().toUpperCase() || null;
  const correlationId = q.get("correlationId");
  const excludeReadNoise = q.get("excludeReadNoise") === "true";

  need(!actorId || /^[0-9a-f-]{36}$/i.test(actorId), 400, "Invalid request");
  need(!correlationId || /^[0-9a-f-]{36}$/i.test(correlationId), 400, "Invalid request");
  need(!from || !to || from < to, 400, "Invalid time range");
  need(!result || ["SUCCESS", "DENIED", "FAILURE"].includes(result), 400, "Invalid audit filter");
  need(!actorType || ["USER", "SYSTEM"].includes(actorType), 400, "Invalid audit filter");
  need(!resourceId || resourceId.length <= 128, 400, "Invalid audit filter");
  need(!action || action.length <= 64, 400, "Invalid audit filter");
  if (category) matchAuditCategory(category, "AUDIT_SEARCH");
  let actionPrefix: string | null = null;
  let actionMatchedSet: Set<string> | null = null;
  if (action) {
    const upper = action.toUpperCase();
    if (upper.endsWith("*") || upper.endsWith("_")) {
      actionPrefix = upper.endsWith("*") ? upper.slice(0, -1) : upper;
      need(actionPrefix.length > 0, 400, "Invalid audit filter");
    } else {
      const matchedCodes = matchAuditActionCodes(action);
      if (matchedCodes.length > 0) actionMatchedSet = new Set(matchedCodes);
    }
  }

  return db.audit
    .filter((e) => {
      const eActorType = e.actorType ?? (e.actorId ? "USER" : "SYSTEM");
      if (actorId && e.actorId !== actorId) return false;
      if (resourceId && e.resourceId !== resourceId) return false;
      if (from && e.createdAt < from) return false;
      if (to && e.createdAt >= to) return false;
      if (result && e.result !== result) return false;
      if (actorType && eActorType !== actorType) return false;
      if (correlationId && e.correlationId !== correlationId) return false;
      if (category && !matchAuditCategory(category, e.action)) return false;
      if (action) {
        if (actionPrefix) {
          if (!e.action.toUpperCase().startsWith(actionPrefix)) return false;
        } else if (actionMatchedSet) {
          if (!actionMatchedSet.has(e.action) && !e.action.toLowerCase().includes(action.toLowerCase())) return false;
        } else if (!e.action.toLowerCase().includes(action.toLowerCase())) {
          return false;
        }
      }
      if (excludeReadNoise && AUDIT_READ_NOISE_ACTIONS.has(e.action)) return false;
      return true;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

function mockCsvCell(raw: unknown): string {
  let s = raw == null ? "" : String(raw);
  const trimmed = s.trimStart();
  if (/^[=+\-@\t\r]/.test(s) || /^[=+\-@]/.test(trimmed)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

on("GET", "/audit-events", (c) => {
  req(c.actor, "AUDITOR");
  const q = c.query;
  const cursorCreatedAt = q.get("cursorCreatedAt");
  const cursorId = q.get("cursorId");
  const offset = Number(q.get("offset") ?? 0);
  const limit = Number(q.get("limit") ?? 20);
  need(Number.isInteger(limit) && limit >= 1 && limit <= 100 && offset >= 0, 400, "Invalid pagination");
  need(Boolean(cursorCreatedAt) === Boolean(cursorId), 400, "Invalid pagination");
  need(!cursorCreatedAt || offset === 0, 400, "Invalid pagination");
  let rows = filterAuditRows(c.db, q);
  if (cursorCreatedAt && cursorId) {
    rows = rows.filter((e) => e.createdAt < cursorCreatedAt || (e.createdAt === cursorCreatedAt && e.id < cursorId));
  }
  const sliced = (cursorCreatedAt ? rows.slice(0, limit) : rows.slice(offset, offset + limit)).map((e) => outAudit(c.db, e));
  audit(c.db, c.actor.id, "AUDIT_SEARCH", c.actor.id, c.now);
  return sliced;
});

on("GET", "/audit-events/summary", (c) => {
  req(c.actor, "AUDITOR");
  const rows = filterAuditRows(c.db, c.query);
  return {
    totalEvents: rows.length,
    deniedEvents: rows.filter((e) => e.result === "DENIED").length,
    failureEvents: rows.filter((e) => e.result === "FAILURE").length,
    accessControlEvents: rows.filter((e) => MOCK_ACCESS_CONTROL(e.action)).length,
    recordAmendedEvents: rows.filter((e) => e.action === "RECORD_AMENDED").length,
    systemEvents: rows.filter((e) => (e.actorType ?? (e.actorId ? "USER" : "SYSTEM")) === "SYSTEM").length,
    chainedEvents: rows.filter((e) => Boolean(e.eventHash)).length,
    legacyUnchainedEvents: rows.filter((e) => !e.eventHash).length,
    latestEventAt: rows[0]?.createdAt ?? null,
  };
});

on("GET", "/audit-events/export", (c) => {
  req(c.actor, "AUDITOR");
  const maxRows = Number(c.query.get("maxRows") ?? 5000);
  need(Number.isInteger(maxRows) && maxRows >= 1 && maxRows <= 5000, 400, "Invalid export limit");
  const all = filterAuditRows(c.db, c.query);
  const truncated = all.length > maxRows;
  const rows = all.slice(0, maxRows).map((e) => outAudit(c.db, e));
  const header = "STT chuỗi,Mã sự kiện (UUID),Thời điểm (UTC),Mã hành động,Hành động (tiếng Việt),Kết quả,Loại tác nhân,Nhãn tác nhân,Mã tác nhân (UUID),Mã đối tượng,Correlation ID,Mã băm sự kiện (event_hash),Mã băm liền trước (prev_hash)";
  const lines = rows.map((r) => [
    r.chainSeq ?? "", r.id, r.createdAt, r.action, auditActionLabel(r.action, r.result),
    AUDIT_RESULT_LABEL[r.result] ?? r.result, r.actorType, r.actorLabel, r.actorId ?? "",
    r.resourceId, r.correlationId, r.eventHash ?? "", r.prevHash ?? "",
  ].map(mockCsvCell).join(","));
  const csv = "\uFEFF" + [header, ...lines].join("\r\n") + "\r\n";
  const sha = mockDigest64(csv);
  const nowIso = new Date(c.now).toISOString();
  audit(c.db, c.actor.id, "AUDIT_EXPORT", `export:${rows.length}:${sha.slice(0, 12)}`, c.now);
  return {
    filename: `cliniccare-audit-${nowIso.slice(0, 10).replace(/-/g, "")}.csv`,
    contentType: "text/csv;charset=utf-8",
    exportedAt: nowIso,
    rowCount: rows.length,
    maxRows,
    truncated,
    contentSha256: sha,
    csv,
  };
});

on("POST", "/audit-events/verify", (c) => {
  req(c.actor, "AUDITOR");
  const rawMax = c.query.get("maxEvents");
  const maxEvents = rawMax == null ? 10000 : Number(rawMax);
  need(Number.isInteger(maxEvents) && maxEvents >= 1 && maxEvents <= 50000, 400, "Invalid pagination");
  const chained = c.db.audit.filter((e) => e.chainSeq != null).sort((a, b) => (a.chainSeq ?? 0) - (b.chainSeq ?? 0));
  const legacy = c.db.audit.length - chained.length;
  let expectedSeq = 1;
  let expectedPrev = MOCK_GENESIS_HASH;
  let mismatchReason: string | null = null;
  let firstBrokenSeq: number | null = null;
  let firstBrokenEventId: string | null = null;
  let checked = 0;
  for (const e of chained) {
    if (checked >= maxEvents) break;
    if (e.chainSeq !== expectedSeq) {
      mismatchReason = "SEQUENCE_GAP"; firstBrokenSeq = expectedSeq; firstBrokenEventId = e.id; break;
    }
    if (e.prevHash !== expectedPrev) {
      mismatchReason = "PREV_HASH_MISMATCH"; firstBrokenSeq = e.chainSeq; firstBrokenEventId = e.id; break;
    }
    const recomputed = mockAuditEventHash({
      chainSeq: e.chainSeq, prevHash: e.prevHash, id: e.id, createdAt: e.createdAt,
      actorType: e.actorType ?? (e.actorId ? "USER" : "SYSTEM"),
      actorId: e.actorId, actorLabel: e.actorLabel ?? null,
      action: e.action, resourceId: e.resourceId, result: e.result, correlationId: e.correlationId,
    });
    if (recomputed !== e.eventHash) {
      mismatchReason = "HASH_MISMATCH"; firstBrokenSeq = e.chainSeq; firstBrokenEventId = e.id; break;
    }
    checked++;
    expectedPrev = e.eventHash;
    expectedSeq++;
  }
  const head = chained[chained.length - 1];
  const truncated = !mismatchReason && checked === maxEvents && chained.length > checked;
  const status = mismatchReason ? "TAMPERED" : chained.length === 0 ? "LEGACY_ONLY" : "VERIFIED";
  audit(c.db, c.actor.id, "AUDIT_INTEGRITY_VERIFIED", `${status}:${checked}`, c.now);
  return {
    status,
    algorithm: "HMAC-SHA256-CHAIN-V1",
    verifiedAt: new Date(c.now).toISOString(),
    checkedCount: checked,
    totalChainedCount: chained.length,
    legacyUnchainedCount: legacy,
    truncated,
    headSeq: head?.chainSeq ?? 0,
    headHash: head?.eventHash ?? MOCK_GENESIS_HASH,
    firstBrokenSeq,
    firstBrokenEventId,
    mismatchReason,
  };
});

on("GET", "/audit-events/retention", (c) => {
  req(c.actor, "AUDITOR");
  const hotDays = 365;
  const cutoff = new Date(c.now - hotDays * 86400000).toISOString();
  const sorted = [...c.db.audit].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const batches = [...(c.db.auditArchives ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const lastTo = batches.reduce<string | null>((acc, b) => (!acc || b.toCreatedAt > acc ? b.toCreatedAt : acc), null);
  const eligible = sorted.filter((e) => e.createdAt < cutoff && (!lastTo || e.createdAt >= lastTo)).length;
  return {
    hotRetentionDays: hotDays,
    archiveRetentionDays: 1825,
    exportMaxRows: 5000,
    deletionPolicy: "APPEND_ONLY_NO_APP_DELETE",
    totalEvents: sorted.length,
    oldestEventAt: sorted[0]?.createdAt ?? null,
    newestEventAt: sorted[sorted.length - 1]?.createdAt ?? null,
    eligibleForArchiveCount: eligible,
    archiveCutoffAt: cutoff,
    archiveBatchCount: batches.length,
    recentBatches: batches.slice(0, 10),
  };
});

on("POST", "/audit-events/archive", (c) => {
  req(c.actor, "AUDITOR");
  const before = typeof c.body?.before === "string" && c.body.before ? c.body.before : new Date(c.now - 365 * 86400000).toISOString();
  const nowIso = new Date(c.now).toISOString();
  need(before <= nowIso, 400, "Invalid time range");
  const notes = typeof c.body?.notes === "string" && c.body.notes.trim() ? c.body.notes.trim() : null;
  need(!notes || notes.length <= 500, 400, "Invalid request");
  const batches = c.db.auditArchives ?? (c.db.auditArchives = []);
  const lastTo = batches.reduce<string | null>((acc, b) => (!acc || b.toCreatedAt > acc ? b.toCreatedAt : acc), null);
  need(!lastTo || lastTo < before, 409, "No unarchived audit events in selected period");
  const events = c.db.audit
    .filter((e) => e.createdAt < before && (!lastTo || e.createdAt >= lastTo))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  need(events.length > 0, 409, "No unarchived audit events in selected period");
  const seqs = events.map((e) => e.chainSeq).filter((n): n is number => typeof n === "number");
  const batch = {
    id: mid(),
    fromCreatedAt: lastTo ?? events[0].createdAt,
    toCreatedAt: before,
    eventCount: events.length,
    firstChainSeq: seqs.length ? seqs[0] : null,
    lastChainSeq: seqs.length ? seqs[seqs.length - 1] : null,
    batchHash: mockDigest64(events.map((e) => `${e.id}:${e.eventHash ?? ""}`).join("|")),
    retentionDays: 1825,
    createdBy: c.actor.id,
    createdAt: nowIso,
    notes,
  };
  batches.push(batch);
  audit(c.db, c.actor.id, "AUDIT_ARCHIVE_CREATED", batch.id, c.now);
  return batch;
});

const MOCK_DEMO_PATIENT_ID = "00000000-0000-0000-0000-000000000003";
const MOCK_DEMO_PATIENT2_ID = "00000000-0000-0000-0000-000000000004";

function mockPatientLabel(u: MUser): string {
  const uname = mockUsername(u) ?? "";
  if (!uname || u.name.toLowerCase() === uname.toLowerCase()) return u.name;
  return `${u.name} (${uname})`;
}

function resetMockDemoData(c: Ctx) {
  const requestedDoctorId = typeof c.body?.doctorId === "string" ? c.body.doctorId.trim() : "";
  const requestedPatientQuery = typeof c.body?.patientQuery === "string" ? c.body.patientQuery.trim() : "";

  c.db.users.forEach((u) => {
    if (
      u.id === "00000000-0000-0000-0000-000000000001" ||
      u.id === "00000000-0000-0000-0000-000000000002" ||
      u.id === MOCK_DEMO_PATIENT_ID ||
      u.id === MOCK_DEMO_PATIENT2_ID
    ) {
      u.active = true;
    }
  });
  const defaultDoc = c.db.doctors.find((d) => d.id === D1);
  if (defaultDoc) defaultDoc.active = true;

  const doc = requestedDoctorId
    ? find(c.db.doctors, requestedDoctorId)
    : c.db.doctors.find(
        (d) => d.id === D1 && d.active && c.db.users.find((u) => u.id === d.userId)?.active,
      ) ??
      c.db.doctors.find((d) => d.active && c.db.users.find((u) => u.id === d.userId)?.active);
  need(doc, 409, "No active doctor available");
  need(doc!.active, 409, "Doctor inactive");
  const doctorUser = c.db.users.find((u) => u.id === doc!.userId);
  need(doctorUser?.active, 409, "Doctor account is disabled");
  const doctorName = doctorUser?.name ?? "Bác sĩ trình diễn";

  let primaryPatient: MUser | undefined;
  if (!requestedPatientQuery) {
    primaryPatient = c.db.users.find((u) => u.id === MOCK_DEMO_PATIENT_ID);
    need(primaryPatient, 404, "Patient account not found");
  } else {
    const patients = c.db.users.filter((u) => u.roles.includes("PATIENT"));
    let matches: MUser[];
    if (ACCOUNT_UUID.test(requestedPatientQuery)) {
      matches = patients.filter((u) => u.id.toLowerCase() === requestedPatientQuery.toLowerCase());
    } else if (ACCOUNT_EMAIL.test(requestedPatientQuery)) {
      const email = requestedPatientQuery.toLowerCase();
      matches = patients.filter((u) => u.email.toLowerCase() === email);
    } else {
      const phone = normalizePhone(requestedPatientQuery);
      if (phone) {
        matches = patients.filter((u) => u.phone && normalizePhone(u.phone) === phone);
      } else {
        const qLower = requestedPatientQuery.toLowerCase();
        matches = patients.filter((u) => (mockUsername(u) ?? "").toLowerCase() === qLower);
      }
    }
    need(matches.length > 0, 404, "Patient account not found");
    need(matches.length === 1, 409, "Multiple accounts match; use exact account ID");
    need(matches[0].active, 409, "Patient account is disabled");
    primaryPatient = matches[0];
  }

  const secondaryCandidateId =
    primaryPatient!.id === MOCK_DEMO_PATIENT2_ID ? MOCK_DEMO_PATIENT_ID : MOCK_DEMO_PATIENT2_ID;
  const secondaryCandidate = c.db.users.find((u) => u.id === secondaryCandidateId && u.active);
  const secondaryPatient = secondaryCandidate ?? primaryPatient!;

  c.db.avail = [];
  c.db.timeoff = [];
  c.db.slots = [];
  c.db.appts = [];
  c.db.tickets = [];
  c.db.records = [];
  c.db.rx = [];
  c.db.sessions = [];
  c.db.notifs = [];
  c.db.idem = {};

  const nowMin = Math.floor(c.now / MIN) * MIN;
  const today = dayKey(new Date(nowMin));
  const dayStart = Date.parse(startOfDayIso(today));
  const dayEnd = dayStart + 86400_000;

  const sameDayStart = (preferredMs: number, durMin: number, fallbackMs: number) => {
    const durMs = durMin * MIN;
    if (preferredMs >= dayStart && preferredMs + durMs <= dayEnd) return preferredMs;
    if (fallbackMs >= dayStart && fallbackMs + durMs <= dayEnd) return fallbackMs;
    return Math.max(dayStart, dayEnd - durMs);
  };

  const ensureSlot = (
    preferredMs: number,
    durMin: number,
    mode: "IN_PERSON" | "REMOTE",
    shiftBackward = false,
  ): MSlot => {
    const durMs = durMin * MIN;
    let startMs = preferredMs;
    for (let i = 0; i < 20; i++) {
      const startIso = new Date(startMs).toISOString();
      const endIso = new Date(startMs + durMs).toISOString();
      const existing = c.db.slots.find(
        (s) => s.doctorId === doc!.id && s.startAt === startIso && s.endAt === endIso,
      );
      if (!existing) {
        const av: MAvail = {
          id: mid(),
          doctorId: doc!.id,
          startAt: startIso,
          endAt: endIso,
          slotMinutes: durMin,
          mode,
        };
        const slot: MSlot = {
          id: mid(),
          availabilityId: av.id,
          doctorId: doc!.id,
          startAt: startIso,
          endAt: endIso,
          mode,
        };
        c.db.avail.push(av);
        c.db.slots.push(slot);
        return slot;
      }
      if (existing.mode === mode) return existing;
      startMs += shiftBackward ? -MIN : MIN;
    }
    throw new P(409, "Could not allocate demo slot");
  };

  const summaries: {
    id: string;
    mode: string;
    status: string;
    startAt: string;
    endAt: string;
    doctorId: string;
    patientId: string;
    patientLabel: string;
    scenario: string;
    telehealthSessionId: string | null;
    telehealthStatus: string | null;
    queuePosition: number | null;
  }[] = [];

  // 1. Video call sẵn sàng ngay (CONFIRMED + WAITING session)
  const videoStart = nowMin - MIN >= dayStart ? nowMin - MIN : nowMin;
  const videoSlot = ensureSlot(videoStart, 15, "REMOTE", true);
  const videoAppt: MAppt = {
    id: mid(),
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    slotId: videoSlot.id,
    startAt: videoSlot.startAt,
    endAt: videoSlot.endAt,
    mode: "REMOTE",
    status: "CONFIRMED",
    version: 0,
    cancellationReason: null,
    encounterId: null,
  };
  c.db.appts.push(videoAppt);
  const videoSession = {
    id: mid(),
    appointmentId: videoAppt.id,
    status: "WAITING",
    version: 1,
    patientAdmitted: true,
  };
  c.db.sessions.push(videoSession);
  summaries.push({
    id: videoAppt.id,
    mode: "REMOTE",
    status: "CONFIRMED",
    startAt: videoAppt.startAt,
    endAt: videoAppt.endAt,
    doctorId: doc!.id,
    patientId: primaryPatient!.id,
    patientLabel: mockPatientLabel(primaryPatient!),
    scenario: "Video call sẵn sàng ngay (WAITING)",
    telehealthSessionId: videoSession.id,
    telehealthStatus: "WAITING",
    queuePosition: null,
  });

  // 2. Sẵn sàng Check-in & báo chậm
  const videoStartMs = Date.parse(videoSlot.startAt);
  const videoEndMs = Date.parse(videoSlot.endAt);
  const checkinStart = sameDayStart(videoEndMs, 20, videoStartMs - 20 * MIN);
  const checkinSlot = ensureSlot(checkinStart, 20, "IN_PERSON");
  const earlierAnchor = Math.min(videoStartMs, Date.parse(checkinSlot.startAt));
  const laterAnchor = Math.max(videoEndMs, Date.parse(checkinSlot.endAt));
  const checkinAppt: MAppt = {
    id: mid(),
    patientId: secondaryPatient.id,
    doctorId: doc!.id,
    slotId: checkinSlot.id,
    startAt: checkinSlot.startAt,
    endAt: checkinSlot.endAt,
    mode: "IN_PERSON",
    status: "CONFIRMED",
    version: 0,
    cancellationReason: null,
    encounterId: null,
  };
  c.db.appts.push(checkinAppt);
  summaries.push({
    id: checkinAppt.id,
    mode: "IN_PERSON",
    status: "CONFIRMED",
    startAt: checkinAppt.startAt,
    endAt: checkinAppt.endAt,
    doctorId: doc!.id,
    patientId: secondaryPatient.id,
    patientLabel: mockPatientLabel(secondaryPatient),
    scenario: "Sẵn sàng Check-in & báo chậm",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: null,
  });

  // 3. Đã check-in trong hàng đợi #1
  const queuedStart = sameDayStart(earlierAnchor - 20 * MIN, 20, laterAnchor);
  const queuedSlot = ensureSlot(queuedStart, 20, "IN_PERSON");
  const queuedAppt: MAppt = {
    id: mid(),
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    slotId: queuedSlot.id,
    startAt: queuedSlot.startAt,
    endAt: queuedSlot.endAt,
    mode: "IN_PERSON",
    status: "CHECKED_IN",
    version: 1,
    cancellationReason: null,
    encounterId: null,
  };
  c.db.appts.push(queuedAppt);
  c.db.tickets.push({
    id: mid(),
    appointmentId: queuedAppt.id,
    doctorId: doc!.id,
    patientId: primaryPatient!.id,
    position: 1,
    status: "WAITING",
    version: 0,
    checkedInAt: new Date(nowMin).toISOString(),
    day: dayKey(queuedAppt.startAt),
  });
  summaries.push({
    id: queuedAppt.id,
    mode: "IN_PERSON",
    status: "CHECKED_IN",
    startAt: queuedAppt.startAt,
    endAt: queuedAppt.endAt,
    doctorId: doc!.id,
    patientId: primaryPatient!.id,
    patientLabel: mockPatientLabel(primaryPatient!),
    scenario: "Đã check-in — hàng đợi #1 chờ gọi",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: 1,
  });

  // 4. Đang khám (IN_PROGRESS REMOTE, session ENDED)
  const inProgStart = sameDayStart(earlierAnchor - 45 * MIN, 20, laterAnchor + 20 * MIN);
  const inProgSlot = ensureSlot(inProgStart, 20, "REMOTE");
  const inProgEncounterId = mid();
  const inProgAppt: MAppt = {
    id: mid(),
    patientId: secondaryPatient.id,
    doctorId: doc!.id,
    slotId: inProgSlot.id,
    startAt: inProgSlot.startAt,
    endAt: inProgSlot.endAt,
    mode: "REMOTE",
    status: "IN_PROGRESS",
    version: 2,
    cancellationReason: null,
    encounterId: inProgEncounterId,
  };
  c.db.appts.push(inProgAppt);
  const endedSession = {
    id: mid(),
    appointmentId: inProgAppt.id,
    status: "ENDED",
    version: 2,
    patientAdmitted: true,
  };
  c.db.sessions.push(endedSession);
  summaries.push({
    id: inProgAppt.id,
    mode: "REMOTE",
    status: "IN_PROGRESS",
    startAt: inProgAppt.startAt,
    endAt: inProgAppt.endAt,
    doctorId: doc!.id,
    patientId: secondaryPatient.id,
    patientLabel: mockPatientLabel(secondaryPatient),
    scenario: "Đang khám — chờ chốt bệnh án & kê đơn",
    telehealthSessionId: endedSession.id,
    telehealthStatus: "ENDED",
    queuePosition: null,
  });

  // 5. Hoàn tất kèm bệnh án FINAL & đơn thuốc ISSUED
  const completedStart = sameDayStart(earlierAnchor - 75 * MIN, 20, laterAnchor + 40 * MIN);
  const completedSlot = ensureSlot(completedStart, 20, "IN_PERSON");
  const completedEncounterId = mid();
  const completedAppt: MAppt = {
    id: mid(),
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    slotId: completedSlot.id,
    startAt: completedSlot.startAt,
    endAt: completedSlot.endAt,
    mode: "IN_PERSON",
    status: "COMPLETED",
    version: 4,
    cancellationReason: null,
    encounterId: completedEncounterId,
  };
  c.db.appts.push(completedAppt);
  c.db.records.push({
    id: mid(),
    encounterId: completedEncounterId,
    appointmentId: completedAppt.id,
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    version: 1,
    status: "FINAL",
    createdAt: completedAppt.endAt,
    updatedAt: completedAppt.endAt,
    supersedesId: null,
    amendmentReason: null,
    content: JSON.stringify({
      v: 1,
      symptoms: "Ho khan, sổ mũi 3 ngày, không sốt.",
      diagnosis: "Viêm mũi họng cấp",
      plan: "Nghỉ ngơi, uống đủ nước, tái khám nếu sốt trên 38.5°C.",
      notes: "",
      vitals: { bloodPressure: "120/80", heartRate: "78", temperature: "36.8", weight: "54", height: "160" },
    }),
  });
  c.db.rx.push({
    id: mid(),
    encounterId: completedEncounterId,
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    status: "ISSUED",
    version: 1,
    issuedAt: completedAppt.endAt,
    items: [
      {
        medicineName: "Paracetamol 500mg",
        doseText: "1 viên",
        route: "Uống",
        frequency: "Khi sốt, cách nhau >= 6 giờ",
        durationText: "3 ngày",
      },
    ],
  });
  summaries.push({
    id: completedAppt.id,
    mode: "IN_PERSON",
    status: "COMPLETED",
    startAt: completedAppt.startAt,
    endAt: completedAppt.endAt,
    doctorId: doc!.id,
    patientId: primaryPatient!.id,
    patientLabel: mockPatientLabel(primaryPatient!),
    scenario: "Hoàn tất kèm bệnh án FINAL & đơn thuốc",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: null,
  });

  // 6. Đã hủy
  const cancelStart = sameDayStart(earlierAnchor - 100 * MIN, 20, laterAnchor + 60 * MIN);
  const cancelSlot = ensureSlot(cancelStart, 20, "IN_PERSON");
  const cancelAppt: MAppt = {
    id: mid(),
    patientId: secondaryPatient.id,
    doctorId: doc!.id,
    slotId: cancelSlot.id,
    startAt: cancelSlot.startAt,
    endAt: cancelSlot.endAt,
    mode: "IN_PERSON",
    status: "CANCELLED",
    version: 1,
    cancellationReason: "Bận việc đột xuất",
    encounterId: null,
  };
  c.db.appts.push(cancelAppt);
  summaries.push({
    id: cancelAppt.id,
    mode: "IN_PERSON",
    status: "CANCELLED",
    startAt: cancelAppt.startAt,
    endAt: cancelAppt.endAt,
    doctorId: doc!.id,
    patientId: secondaryPatient.id,
    patientLabel: mockPatientLabel(secondaryPatient),
    scenario: "Đã hủy lịch (có lý do)",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: null,
  });

  // 7. Vắng mặt
  const noShowStart = sameDayStart(earlierAnchor - 125 * MIN, 20, laterAnchor + 80 * MIN);
  const noShowSlot = ensureSlot(noShowStart, 20, "IN_PERSON");
  const noShowAppt: MAppt = {
    id: mid(),
    patientId: secondaryPatient.id,
    doctorId: doc!.id,
    slotId: noShowSlot.id,
    startAt: noShowSlot.startAt,
    endAt: noShowSlot.endAt,
    mode: "IN_PERSON",
    status: "NO_SHOW",
    version: 1,
    cancellationReason: null,
    encounterId: null,
    noShowReason: "PATIENT_ABSENT",
  };
  c.db.appts.push(noShowAppt);
  summaries.push({
    id: noShowAppt.id,
    mode: "IN_PERSON",
    status: "NO_SHOW",
    startAt: noShowAppt.startAt,
    endAt: noShowAppt.endAt,
    doctorId: doc!.id,
    patientId: secondaryPatient.id,
    patientLabel: mockPatientLabel(secondaryPatient),
    scenario: "Vắng mặt (No-show)",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: null,
  });

  // 8. Ca tương lai (7 ngày) + lịch từ xa >2h tới
  let futureSlotsCreated = 0;
  for (let offset = 1; offset <= 7; offset++) {
    const day = addDays(today, offset);
    const holiday = (c.db.clinicHolidays ?? []).find((h) => h.startDate <= day && day <= h.endDate);
    let opensAt: string | null = null;
    let closesAt: string | null = null;
    if (holiday) {
      if (holiday.closed) continue;
      opensAt = holiday.opensAt;
      closesAt = holiday.closesAt;
    } else {
      const dow = ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
      const dh = c.db.clinicHours.find((x) => x.dayOfWeek === dow);
      opensAt = dh?.opensAt ?? null;
      closesAt = dh?.closesAt ?? null;
    }
    if (!opensAt || !closesAt) continue;

    const addShift = (shiftFrom: string, shiftTo: string, mode: "IN_PERSON" | "REMOTE") => {
      const from = opensAt! > shiftFrom ? opensAt! : shiftFrom;
      const to = closesAt! < shiftTo ? closesAt! : shiftTo;
      if (from >= to) return;
      const startIso = localToIso(day, from);
      const rawEndMs = Date.parse(localToIso(day, to));
      const startMs = Date.parse(startIso);
      const mins = Math.floor((rawEndMs - startMs) / MIN);
      if (mins < 20) return;
      const alignedEndIso = new Date(startMs + Math.floor(mins / 20) * 20 * MIN).toISOString();
      const av: MAvail = {
        id: mid(),
        doctorId: doc!.id,
        startAt: startIso,
        endAt: alignedEndIso,
        slotMinutes: 20,
        mode,
      };
      const newSlots = genSlots(av);
      c.db.avail.push(av);
      c.db.slots.push(...newSlots);
      futureSlotsCreated += newSlots.length;
    };
    addShift("08:00", "12:00", "IN_PERSON");
    addShift("13:00", "17:00", "REMOTE");
  }

  const tomorrow14Iso = localToIso(addDays(today, 1), "14:00");
  const minUpcomingMs = nowMin + 3 * 3600_000;
  const searchFromMs = Math.max(Date.parse(tomorrow14Iso), minUpcomingMs);
  const pickedRemote =
    c.db.slots
      .filter((s) => s.doctorId === doc!.id && s.mode === "REMOTE" && Date.parse(s.startAt) >= searchFromMs)
      .sort((a, b) => a.startAt.localeCompare(b.startAt))[0] ??
    c.db.slots
      .filter((s) => s.doctorId === doc!.id && s.mode === "REMOTE" && Date.parse(s.startAt) >= minUpcomingMs)
      .sort((a, b) => a.startAt.localeCompare(b.startAt))[0] ??
    ensureSlot(Math.floor(searchFromMs / MIN) * MIN, 20, "REMOTE");

  const upcomingAppt: MAppt = {
    id: mid(),
    patientId: primaryPatient!.id,
    doctorId: doc!.id,
    slotId: pickedRemote.id,
    startAt: pickedRemote.startAt,
    endAt: pickedRemote.endAt,
    mode: "REMOTE",
    status: "CONFIRMED",
    version: 0,
    cancellationReason: null,
    encounterId: null,
  };
  c.db.appts.push(upcomingAppt);
  summaries.push({
    id: upcomingAppt.id,
    mode: "REMOTE",
    status: "CONFIRMED",
    startAt: upcomingAppt.startAt,
    endAt: upcomingAppt.endAt,
    doctorId: doc!.id,
    patientId: primaryPatient!.id,
    patientLabel: mockPatientLabel(primaryPatient!),
    scenario: "Lịch từ xa sắp tới (>2h) — test đổi/hủy lịch",
    telehealthSessionId: null,
    telehealthStatus: null,
    queuePosition: null,
  });

  audit(c.db, c.actor.id, "DEMO_DATA_RESET", doc!.id, c.now);
  return {
    resetAt: new Date(c.now).toISOString(),
    doctorId: doc!.id,
    doctorName,
    primaryPatientId: primaryPatient!.id,
    primaryPatientLabel: mockPatientLabel(primaryPatient!),
    videoCallAppointmentId: videoAppt.id,
    videoCallSessionId: videoSession.id,
    videoCallWindowEndsAt: new Date(Date.parse(videoAppt.startAt) + 15 * MIN).toISOString(),
    createdAppointments: summaries.length,
    futureSlotsCreated,
    appointments: summaries,
  };
}

on("GET", "/admin/demo/status", (c) => {
  req(c.actor, "ADMINISTRATOR");
  const doctors = c.db.doctors
    .map((d) => {
      const u = c.db.users.find((x) => x.id === d.userId);
      const specialties = d.specialtyIds
        .map((sid) => c.db.specialties.find((s) => s.id === sid)?.name)
        .filter((name): name is string => Boolean(name))
        .sort((a, b) => a.localeCompare(b, "vi"));
      return {
        id: d.id,
        userId: d.userId,
        displayName: u?.name ?? "doctor",
        username: u ? mockUsername(u) : null,
        email: u?.email || null,
        phone: u?.phone ?? null,
        specialties,
        active: d.active,
        accountActive: u?.active ?? false,
        demoAccount: d.id === D1,
      };
    })
    .sort((a, b) => {
      const r = (a.id === D1 ? 0 : 1) - (b.id === D1 ? 0 : 1);
      if (r !== 0) return r;
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.accountActive !== b.accountActive) return a.accountActive ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, "vi") || a.id.localeCompare(b.id);
    })
    .slice(0, 100);
  const patients = c.db.users
    .filter((u) => u.roles.includes("PATIENT"))
    .sort((a, b) => {
      const rank = (id: string) =>
        id === MOCK_DEMO_PATIENT_ID ? 0 : id === MOCK_DEMO_PATIENT2_ID ? 1 : 2;
      const r = rank(a.id) - rank(b.id);
      if (r !== 0) return r;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return a.name.localeCompare(b.name, "vi") || a.id.localeCompare(b.id);
    })
    .slice(0, 100)
    .map((u) => ({
      id: u.id,
      displayName: u.name,
      username: mockUsername(u),
      email: u.email || null,
      phone: u.phone ?? null,
      active: u.active,
      demoAccount: u.id === MOCK_DEMO_PATIENT_ID || u.id === MOCK_DEMO_PATIENT2_ID,
    }));
  return {
    enabled: true,
    defaultDoctorId: D1,
    defaultPatientId: MOCK_DEMO_PATIENT_ID,
    defaultPatientEmail: "patient@example.test",
    defaultSecondaryPatientEmail: "patient2@example.test",
    doctors,
    patients,
  };
});

on("POST", "/admin/demo/reset", async (c) => {
  req(c.actor, "ADMINISTRATOR");
  await syncClearSignals();
  return resetMockDemoData(c);
});

export async function mockFetch(input: string, init: RequestInit): Promise<Response> {
  const url = new URL(input, "http://mock.local");
  const path = url.pathname.replace(/^\/api/, "");
  const method = (init.method ?? "GET").toUpperCase();
  const isSignalRoute = path.endsWith("/signals");
  if (!isSignalRoute) {
    await new Promise((r) => setTimeout(r, 80 + Math.random() * 150));
  }
  const headers = new Headers(init.headers);
  try {
    const db = await syncPullDb();
    const token = (headers.get("Authorization") ?? "").replace("Bearer mock.", "");
    const u = db.users.find((x) => x.id === token);
    need(u, 401, "Invalid identity");
    need(u!.active, 403, "Account disabled");
    const now = Date.now();
    // Outbox giả lập: PENDING → SENT sau ~2,5 giây.
    let notifsChanged = false;
    db.notifs.forEach((job) => {
      if (job.status !== "PENDING" || now < job.sendAt) return;
      notifsChanged = true;
      const appointment = db.appts.find(a => a.id === job.appointmentId);
      if (job.eventType === "DELAY_NOTICE" && appointment &&
        (job.appointmentVersion !== appointment.version || !canSendDelayNotice(appointment, now) ||
          (job.estimatedStartAt && Date.parse(job.estimatedStartAt) <= now))) {
        job.status = "SKIPPED";
        job.lastError = job.appointmentVersion !== appointment.version
          ? "OBSOLETE_VERSION" : "DELAY_NOTICE_NO_LONGER_APPLICABLE";
      } else {
        job.status = "SENT";
        job.attempts = 1;
      }
    });
    for (const [m, re, h] of routes) {
      const match = re.exec(path);
      if (m !== method || !match) continue;
      let body: unknown;
      try { body = init.body ? JSON.parse(String(init.body)) : undefined; } catch { throw new P(400, "Invalid request"); }
      const isCommand = (method === "POST" && /\/(check-in|progress|reschedule|cancel|next|skip|amendments|issue|telehealth-session|start|end)$/.test(path)) ||
        (method === "PUT" && /\/(record|prescriptions\/[^/]+)$/.test(path)) ||
        (method === "POST" && (/^\/appointments$/.test(path) || /^\/encounters\/[^/]+\/prescriptions$/.test(path)));
      if (isCommand) need(headers.get("Idempotency-Key"),400,"Valid Idempotency-Key required");
      const out = await h({ db, actor: { id: u!.id, roles: u!.roles }, body, query: url.searchParams, params: match.slice(1), headers, now });
      if ((method !== "GET" && !isSignalRoute) || notifsChanged) {
        await syncPushDb();
      } else {
        persist();
      }
      if (out instanceof Response) return out;
      return out === undefined ? res(204) : res(200, out);
    }
    throw new P(404, "Resource not found");
  } catch (e) {
    if (e instanceof P) return prob(e);
    console.error("[mock]", e);
    return prob(new P(503, "Storage or audit temporarily unavailable"));
  }
}
