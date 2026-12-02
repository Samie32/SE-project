import { useState } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, RefreshCw, RotateCcw, Sparkles, Video } from "lucide-react";
import {
  getDemoStatus,
  resetDemoData,
  type DemoDoctorOption,
  type DemoPatientOption,
  type DemoResetResult,
} from "@/api/demo";
import { errorMessage } from "@/core/client";
import { formatTime } from "@/core/datetime";
import { useDirectory } from "@/core/directory";
import { MODE_SHORT, apptCode, patientCode } from "@/core/labels";
import { useAsync } from "@/core/useAsync";
import {
  ConfirmDialog,
  Field,
  Notice,
  PageHead,
  Panel,
  StatusPill,
  useToast,
} from "@/ui";

function formatDoctorDisplayName(displayName: string): string {
  return /^BS\.\s/i.test(displayName) ? displayName : `BS. ${displayName}`;
}

function formatDoctorOption(d: DemoDoctorOption): string {
  const name = formatDoctorDisplayName(d.displayName);
  const account = d.username ? `@${d.username}` : d.email ?? "";
  const spec = d.specialties.length > 0 ? d.specialties.join(", ") : "";
  const details = [account, spec].filter(Boolean).join(" · ");
  const tag = d.demoAccount ? "Demo" : "Bác sĩ";
  const statusSuffix = !d.active ? " · Tạm ngưng" : !d.accountActive ? " · Đã khóa" : "";
  return `${name}${details ? ` — ${details}` : ""} [${tag}${statusSuffix}]`;
}

function formatPatientOption(p: DemoPatientOption): string {
  const contact = [p.email, p.phone].filter(Boolean).join(" · ");
  const tag = p.demoAccount ? "Demo" : "Đăng ký";
  const lockSuffix = p.active ? "" : " · Đã khóa";
  return `${p.displayName}${contact ? ` — ${contact}` : p.username ? ` (@${p.username})` : ""} [${tag}${lockSuffix}]`;
}

export function DemoResetSection() {
  const dir = useDirectory();
  const toast = useToast();
  const statusQuery = useAsync(getDemoStatus, []);
  const doctors: DemoDoctorOption[] =
    statusQuery.data?.doctors ??
    dir.doctors.map((d) => ({
      id: d.id,
      userId: d.userId ?? "",
      displayName: d.displayName ?? dir.doctorName(d.id),
      username: null,
      email: null,
      phone: null,
      specialties: d.specialtyIds
        .map((sid) => dir.specialties.find((s) => s.id === sid)?.name)
        .filter((name): name is string => Boolean(name)),
      active: d.active,
      accountActive: true,
      demoAccount: d.id === statusQuery.data?.defaultDoctorId,
    }));
  const patients = statusQuery.data?.patients ?? [];

  const [doctorId, setDoctorId] = useState("");
  const [doctorFilter, setDoctorFilter] = useState("");
  const [patientId, setPatientId] = useState("");
  const [patientFilter, setPatientFilter] = useState("");
  const [refreshingAccounts, setRefreshingAccounts] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resetError, setResetError] = useState("");
  const [result, setResult] = useState<DemoResetResult | null>(null);

  const doctorNeedle = doctorFilter.trim().toLowerCase();
  const filteredDoctors = doctorNeedle
    ? doctors.filter((d) =>
        [d.displayName, d.username, d.email, d.phone, ...d.specialties, d.id]
          .filter(Boolean)
          .some((val) => val!.toLowerCase().includes(doctorNeedle)),
      )
    : doctors;

  const selectedDoctorId =
    (doctorId && filteredDoctors.some((d) => d.id === doctorId) ? doctorId : "") ||
    (statusQuery.data?.defaultDoctorId &&
    filteredDoctors.some((d) => d.id === statusQuery.data?.defaultDoctorId)
      ? statusQuery.data?.defaultDoctorId ?? ""
      : filteredDoctors.find((d) => d.active && d.accountActive)?.id ?? filteredDoctors[0]?.id ?? "");

  const selectedDoctor = doctors.find((d) => d.id === selectedDoctorId) ?? null;
  const noMatchingDoctor = doctors.length > 0 && filteredDoctors.length === 0;
  const doctorReady =
    !noMatchingDoctor &&
    (selectedDoctor === null || (selectedDoctor.active && selectedDoctor.accountActive));

  const needle = patientFilter.trim().toLowerCase();
  const filteredPatients = needle
    ? patients.filter((p) =>
        [p.displayName, p.email, p.phone, p.username, patientCode(p.id), p.id]
          .filter(Boolean)
          .some((val) => val!.toLowerCase().includes(needle)),
      )
    : patients;

  const selectedPatientId =
    (patientId && filteredPatients.some((p) => p.id === patientId) ? patientId : "") ||
    (statusQuery.data?.defaultPatientId &&
    filteredPatients.some((p) => p.id === statusQuery.data?.defaultPatientId)
      ? statusQuery.data?.defaultPatientId ?? ""
      : filteredPatients[0]?.id ?? "");

  const selectedPatient = patients.find((p) => p.id === selectedPatientId) ?? null;
  const noMatchingPatient = patients.length > 0 && filteredPatients.length === 0;
  const patientReady = !noMatchingPatient && (selectedPatient === null || selectedPatient.active);
  const selectedDoctorName = selectedDoctor
    ? `${formatDoctorDisplayName(selectedDoctor.displayName)}${selectedDoctor.username ? ` (@${selectedDoctor.username})` : ""}`
    : selectedDoctorId
      ? dir.doctorName(selectedDoctorId)
      : "Bác sĩ mặc định";
  const confirmTargetSummary = selectedPatient
    ? ` Bác sĩ: ${selectedDoctorName} · Bệnh nhân video call: ${selectedPatient.displayName}${selectedPatient.email ? ` (${selectedPatient.email})` : ""}.`
    : "";

  const handleRefreshAccounts = async () => {
    setRefreshingAccounts(true);
    try {
      const fresh = await getDemoStatus();
      statusQuery.setData(fresh);
      toast.success("Đã cập nhật danh sách tài khoản.");
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setRefreshingAccounts(false);
    }
  };

  const handleConfirmReset = async () => {
    setBusy(true);
    setResetError("");
    try {
      const payload = await resetDemoData({
        doctorId: selectedDoctorId || undefined,
        patientQuery: selectedPatientId || undefined,
      });
      setResult(payload);
      setConfirmOpen(false);
      getDemoStatus().then(statusQuery.setData).catch(() => undefined);
      toast.success("Đã đặt lại dữ liệu demo chuẩn. Video call sẵn sàng ngay!");
    } catch (e) {
      setResetError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const disabledByProfile = statusQuery.status === 404;

  return (
    <>
      {statusQuery.loading && !statusQuery.data ? (
        <div className="empty" role="status" aria-busy="true">
          Đang tải…
        </div>
      ) : disabledByProfile ? (
        <Notice tone="info">
          <b>Chức năng đặt lại demo chưa được bật trên môi trường này.</b> Máy chủ backend chỉ mở API
          này khi chạy với profile <code>demo</code> (hoặc ở chế độ giả lập trình duyệt).
        </Notice>
      ) : statusQuery.error ? (
        <Notice
          tone="error"
          actions={
            <button type="button" className="btn sm" onClick={statusQuery.reload}>
              Thử lại
            </button>
          }
        >
          {statusQuery.error}
        </Notice>
      ) : (
        <div className="stack demo-stack">
          <Panel
            title="Đặt lại lịch demo chuẩn"
            subtitle="Tạo đồng thời 8 lịch mẫu phủ đủ 6 trạng thái và mở sẵn 1 phòng khám từ xa trong khung giờ hiện tại."
          >
            <div className="demo-grid">
              <Field
                label={
                  doctors.length > 0
                    ? `Bác sĩ trình diễn (${doctors.length} tài khoản)`
                    : "Bác sĩ trình diễn"
                }
                hint="Mặc định ưu tiên bác sĩ demo đầu tiên; xem tên đăng nhập (username) bên dưới để vào đúng tài khoản bác sĩ."
              >
                {(id) => (
                  <>
                    {doctors.length > 6 && (
                      <input
                        type="search"
                        className="field demo-patient-filter"
                        aria-label="Lọc nhanh tài khoản bác sĩ"
                        placeholder="Lọc nhanh bác sĩ theo tên, username, email, chuyên khoa…"
                        value={doctorFilter}
                        disabled={busy || refreshingAccounts}
                        onChange={(e) => setDoctorFilter(e.target.value)}
                      />
                    )}
                    <div className="demo-select-row">
                      <select
                        id={id}
                        className="field"
                        value={selectedDoctorId}
                        disabled={
                          busy ||
                          refreshingAccounts ||
                          (doctors.length > 0 && filteredDoctors.length === 0)
                        }
                        onChange={(e) => setDoctorId(e.target.value)}
                      >
                        {doctors.length === 0 ? (
                          <option value="">Mặc định (doctor)</option>
                        ) : filteredDoctors.length === 0 ? (
                          <option value="">Không tìm thấy tài khoản bác sĩ phù hợp.</option>
                        ) : (
                          filteredDoctors.map((d) => (
                            <option key={d.id} value={d.id}>
                              {formatDoctorOption(d)}
                            </option>
                          ))
                        )}
                      </select>
                      <button
                        type="button"
                        className="btn sm soft"
                        disabled={busy || refreshingAccounts}
                        onClick={() => void handleRefreshAccounts()}
                        aria-label="Làm mới danh sách tài khoản bác sĩ"
                      >
                        <RefreshCw size={14} aria-hidden /> Làm mới
                      </button>
                    </div>
                    {selectedDoctor && (
                      <div className="demo-patient-card" aria-live="polite">
                        <div className="demo-patient-head">
                          <strong>{formatDoctorDisplayName(selectedDoctor.displayName)}</strong>
                          <span className="demo-patient-badges">
                            <span className={selectedDoctor.demoAccount ? "pill info" : "pill ok"}>
                              {selectedDoctor.demoAccount ? "Tài khoản demo" : "Tài khoản bác sĩ"}
                            </span>
                            <span className={doctorReady ? "pill ok" : "pill bad"}>
                              {!selectedDoctor.active
                                ? "Tạm ngưng"
                                : !selectedDoctor.accountActive
                                  ? "Đã khóa"
                                  : "Đang hoạt động"}
                            </span>
                          </span>
                        </div>
                        <div className="demo-patient-meta">
                          <span>
                            Username: <code>{selectedDoctor.username ?? "Chưa có"}</code>
                          </span>
                          <span>
                            Email: <b>{selectedDoctor.email ?? "Chưa có"}</b>
                          </span>
                          <span>
                            Chuyên khoa:{" "}
                            <b>
                              {selectedDoctor.specialties.length > 0
                                ? selectedDoctor.specialties.join(", ")
                                : "Chưa gán"}
                            </b>
                          </span>
                          {selectedDoctor.phone && (
                            <span>
                              SĐT: <b>{selectedDoctor.phone}</b>
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    {selectedDoctor && !doctorReady && (
                      <div style={{ marginTop: 8 }}>
                        <Notice tone="warn">
                          {!selectedDoctor.active
                            ? "Bác sĩ này đang tạm ngưng nhận lịch nên không thể dùng để đặt lại lịch demo."
                            : "Tài khoản bác sĩ này đang bị khóa nên không thể đăng nhập vào phòng khám."}
                        </Notice>
                      </div>
                    )}
                  </>
                )}
              </Field>

              <Field
                label={
                  patients.length > 0
                    ? `Bệnh nhân vào video call (${patients.length} tài khoản)`
                    : "Bệnh nhân vào video call"
                }
                hint="Hiển thị các tài khoản bệnh nhân đã đăng nhập hệ thống (gồm tài khoản demo và tài khoản đăng ký mới qua Keycloak/Google)."
              >
                {(id) => (
                  <>
                    {patients.length > 6 && (
                      <input
                        type="search"
                        className="field demo-patient-filter"
                        aria-label="Lọc nhanh tài khoản bệnh nhân"
                        placeholder="Lọc nhanh bệnh nhân theo tên, email, SĐT…"
                        value={patientFilter}
                        disabled={busy || refreshingAccounts}
                        onChange={(e) => setPatientFilter(e.target.value)}
                      />
                    )}
                    <div className="demo-select-row">
                      <select
                        id={id}
                        className="field"
                        value={selectedPatientId}
                        disabled={
                          busy ||
                          refreshingAccounts ||
                          (patients.length > 0 && filteredPatients.length === 0)
                        }
                        onChange={(e) => setPatientId(e.target.value)}
                      >
                        {patients.length === 0 ? (
                          <option value="">Mặc định (patient@example.test)</option>
                        ) : filteredPatients.length === 0 ? (
                          <option value="">Không tìm thấy tài khoản bệnh nhân phù hợp.</option>
                        ) : (
                          filteredPatients.map((p) => (
                            <option key={p.id} value={p.id}>
                              {formatPatientOption(p)}
                            </option>
                          ))
                        )}
                      </select>
                      <button
                        type="button"
                        className="btn sm soft"
                        disabled={busy || refreshingAccounts}
                        onClick={() => void handleRefreshAccounts()}
                        aria-label="Làm mới danh sách tài khoản bệnh nhân"
                      >
                        <RefreshCw size={14} aria-hidden /> Làm mới
                      </button>
                    </div>
                    {selectedPatient && (
                      <div className="demo-patient-card" aria-live="polite">
                        <div className="demo-patient-head">
                          <strong>{selectedPatient.displayName}</strong>
                          <span className="demo-patient-badges">
                            <span className={selectedPatient.demoAccount ? "pill info" : "pill ok"}>
                              {selectedPatient.demoAccount ? "Tài khoản demo" : "Tài khoản đăng ký"}
                            </span>
                            <span className={selectedPatient.active ? "pill ok" : "pill bad"}>
                              {selectedPatient.active ? "Đang hoạt động" : "Đã khóa"}
                            </span>
                          </span>
                        </div>
                        <div className="demo-patient-meta">
                          <span>
                            Mã: <code className="mono">{patientCode(selectedPatient.id)}</code>
                          </span>
                          <span>
                            Email: <b>{selectedPatient.email ?? "Chưa có"}</b>
                          </span>
                          <span>
                            SĐT: <b>{selectedPatient.phone ?? "Chưa có"}</b>
                          </span>
                          {selectedPatient.username && (
                            <span>
                              Username: <code>{selectedPatient.username}</code>
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    {selectedPatient && !selectedPatient.active && (
                      <div style={{ marginTop: 8 }}>
                        <Notice tone="warn">
                          Tài khoản bệnh nhân này đang bị khóa nên không thể chọn làm bệnh nhân gọi video.
                        </Notice>
                      </div>
                    )}
                  </>
                )}
              </Field>
            </div>

            {resetError && !confirmOpen && (
              <div style={{ marginTop: 12 }}>
                <Notice tone="error">{resetError}</Notice>
              </div>
            )}

            <div className="row between demo-actions-bar" style={{ marginTop: 16 }}>
              <span className="muted">
                Nhật ký kiểm toán (audit) và bệnh án đã chốt FINAL được giữ nguyên theo nguyên tắc bất biến.
              </span>
              <button
                type="button"
                className="btn primary"
                disabled={busy || !doctorReady || !patientReady}
                onClick={() => {
                  setResetError("");
                  setConfirmOpen(true);
                }}
              >
                <RotateCcw size={16} aria-hidden /> Đặt lại dữ liệu demo chuẩn
              </button>
            </div>
          </Panel>

          {result && (
            <>
              <section className="panel demo-ready-card" aria-live="polite">
                <div className="demo-ready-head">
                  <div className="demo-ready-title">
                    <span className="demo-ready-icon" aria-hidden>
                      <Video size={18} />
                    </span>
                    <div>
                      <h2>Video call đã sẵn sàng ngay!</h2>
                      <p className="sub">
                        Mã lịch <b className="mono">{apptCode(result.videoCallAppointmentId)}</b> · Bác sĩ:{" "}
                        <b>
                          {result.doctorName}
                          {(() => {
                            const matchedDoc = doctors.find((d) => d.id === result.doctorId);
                            return matchedDoc?.username &&
                              matchedDoc.username.toLowerCase() !== result.doctorName.toLowerCase()
                              ? ` (${matchedDoc.username})`
                              : "";
                          })()}
                        </b>{" "}
                        · Bệnh nhân: <b>{result.primaryPatientLabel}</b>
                      </p>
                    </div>
                  </div>
                  <span className="pill ok">
                    <Sparkles size={13} aria-hidden /> Mở tới {formatTime(result.videoCallWindowEndsAt)}
                  </span>
                </div>

                <ol className="demo-steps">
                  <li>
                    <b>Bác sĩ</b>
                    {(() => {
                      const matchedDoc = doctors.find((d) => d.id === result.doctorId);
                      return matchedDoc?.username ? (
                        <>
                          {" "}
                          (<code>{matchedDoc.username}</code>)
                        </>
                      ) : null;
                    })()}{" "}
                    mở <code>Phòng khám từ xa</code> (<code>/doctor/telehealth</code>) và bấm{" "}
                    <b>Bắt đầu phiên khám</b> — không cần chờ đến giờ hẹn.
                  </li>
                  <li>
                    <b>Bệnh nhân</b> (<code>{result.primaryPatientLabel}</code>) mở <code>Khám từ xa</code> (
                    <code>/patient/telehealth</code>), tích đồng ý và bấm <b>Tham gia phòng chờ</b>.
                  </li>
                </ol>

                <div className="row" style={{ marginTop: 12 }}>
                  <Link className="btn sm soft" to="/staff">
                    Xem Dashboard hôm nay
                  </Link>
                  <span className="muted">
                    Đã tạo {result.createdAppointments} lịch mẫu & {result.futureSlotsCreated} khung giờ trống
                    trong 7 ngày tới.
                  </span>
                </div>
              </section>

              <Panel title={`Danh sách lịch demo vừa tạo (${result.appointments.length})`}>
                <div className="tablewrap table-scroll" tabIndex={0} role="region" aria-label="Bảng lịch demo vừa tạo">
                  <table>
                    <thead>
                      <tr>
                        <th>Giờ</th>
                        <th>Mã lịch</th>
                        <th>Bệnh nhân</th>
                        <th>Hình thức</th>
                        <th>Trạng thái</th>
                        <th>Kịch bản demo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.appointments.map((a) => (
                        <tr key={a.id}>
                          <td className="nowrap">
                            <b>{formatTime(a.startAt)}</b>–{formatTime(a.endAt)}
                          </td>
                          <td className="mono">{apptCode(a.id)}</td>
                          <td>
                            <div>{a.patientLabel}</div>
                            <div className="muted mono">{patientCode(a.patientId)}</div>
                          </td>
                          <td>{MODE_SHORT[a.mode]}</td>
                          <td>
                            <StatusPill status={a.status} />
                          </td>
                          <td>{a.scenario}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            </>
          )}

          <Panel title="Bộ dữ liệu chuẩn sau khi reset">
            <div className="demo-grid">
              <div>
                <h3>6 trạng thái lịch được tạo sẵn</h3>
                <ul className="demo-ref-list">
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>CONFIRMED (Từ xa)</b> — phiên ở trạng thái{" "}
                    <code>WAITING</code>, vào gọi video ngay.
                  </li>
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>CONFIRMED (Trực tiếp)</b> — đúng khung giờ check-in &
                    báo chậm ở Lễ tân.
                  </li>
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>CHECKED_IN</b> — đang xếp hàng đợi số #1 chờ gọi khám.
                  </li>
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>IN_PROGRESS</b> — ca từ xa đã kết thúc video, sẵn sàng
                    chốt bệnh án & kê đơn.
                  </li>
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>COMPLETED</b> — có sẵn bệnh án <code>FINAL</code> & đơn
                    thuốc đã phát hành.
                  </li>
                  <li>
                    <CheckCircle2 size={14} aria-hidden /> <b>CANCELLED & NO_SHOW</b> — hiển thị đủ thống kê vắng/hủy và
                    lý do.
                  </li>
                </ul>
              </div>
              <div>
                <h3>Tài khoản demo mặc định</h3>
                <ul className="demo-ref-list">
                  <li>
                    <code>doctor</code> — Bác sĩ phụ trách phiên khám
                  </li>
                  <li>
                    <code>patient</code> (<code>patient@example.test</code>) — Bệnh nhân chính cho video call
                  </li>
                  <li>
                    <code>patient2</code> (<code>patient2@example.test</code>) — Bệnh nhân phụ cho check-in & vắng/hủy
                  </li>
                  <li>
                    <code>receptionist</code> · <code>admin</code> · <code>auditor</code> — Lễ tân, Quản trị, Kiểm toán
                  </li>
                </ul>
              </div>
            </div>
          </Panel>
        </div>
      )}

      {confirmOpen && (
        <ConfirmDialog
          title="Đặt lại dữ liệu demo chuẩn?"
          confirmLabel="Xác nhận đặt lại"
          busy={busy}
          error={resetError}
          message={`Thao tác sẽ dọn các lịch hẹn, hàng đợi và phiên gọi thử hiện có (giữ nguyên nhật ký kiểm toán và bệnh án đã chốt FINAL), rồi tạo lại 8 lịch mẫu chuẩn kèm 1 phòng video call sẵn sàng ngay.${confirmTargetSummary}`}
          onCancel={() => {
            if (!busy) setConfirmOpen(false);
          }}
          onConfirm={() => void handleConfirmReset()}
        />
      )}
    </>
  );
}

/** Trang độc lập (nếu truy cập trực tiếp). */
export function DemoResetPage() {
  return (
    <>
      <PageHead
        eyebrow="Công cụ trình diễn"
        title="Dữ liệu demo chuẩn"
        text="Đặt lại lịch chuẩn đầy đủ 6 trạng thái và mở sẵn 1 phòng video call để vào ngay không cần chờ."
      />
      <DemoResetSection />
    </>
  );
}
