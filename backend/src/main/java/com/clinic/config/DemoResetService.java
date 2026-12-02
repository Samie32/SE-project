package com.clinic.config;

import com.clinic.audit.Audit;
import com.clinic.auth.Access;
import com.clinic.availability.ClinicHours;
import com.clinic.availability.ScheduleService;
import com.clinic.common.Crypto;
import com.clinic.common.Db;
import com.clinic.common.Problem;
import java.time.*;
import java.time.temporal.ChronoUnit;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Resets live demo schedules and appointments into a ready-to-present dataset covering every
 * appointment status plus an immediately joinable/startable Telehealth Video Call.
 */
@Service
@Profile("demo")
public class DemoResetService {
  public static final String DEFAULT_ADMIN_ID = "00000000-0000-0000-0000-000000000001";
  public static final String DEFAULT_DOCTOR_USER_ID = "00000000-0000-0000-0000-000000000002";
  public static final String DEFAULT_PATIENT_ID = "00000000-0000-0000-0000-000000000003";
  public static final String DEFAULT_PATIENT2_ID = "00000000-0000-0000-0000-000000000004";
  public static final String DEFAULT_SPECIALTY_ID = "10000000-0000-0000-0000-000000000001";
  public static final String DEFAULT_DOCTOR_ID = "20000000-0000-0000-0000-000000000001";

  private static final Pattern EMAIL_PATTERN =
      Pattern.compile("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$");
  private static final Pattern VN_MOBILE_PHONE =
      Pattern.compile("^0(3|5|7|8|9)[0-9]{8}$");

  private static final String DEMO_RECORD_CONTENT =
      """
      {"v":1,"symptoms":"Ho khan, sổ mũi 3 ngày, không sốt.","diagnosis":"Viêm mũi họng cấp","plan":"Nghỉ ngơi, uống đủ nước, tái khám nếu sốt trên 38.5°C.","notes":"","vitals":{"bloodPressure":"120/80","heartRate":"78","temperature":"36.8","weight":"54","height":"160"}}""";

  private static final String DEMO_RX_ITEMS =
      """
      [{"medicineName":"Paracetamol 500mg","doseText":"1 viên","route":"Uống","frequency":"Khi sốt, cách nhau >= 6 giờ","durationText":"3 ngày"}]""";

  public record DemoDoctorOption(
      String id,
      String userId,
      String displayName,
      String username,
      String email,
      String phone,
      List<String> specialties,
      boolean active,
      boolean accountActive,
      boolean demoAccount) {}

  public record DemoPatientOption(
      String id,
      String displayName,
      String username,
      String email,
      String phone,
      boolean active,
      boolean demoAccount) {}

  public record DemoStatus(
      boolean enabled,
      String defaultDoctorId,
      String defaultPatientId,
      String defaultPatientEmail,
      String defaultSecondaryPatientEmail,
      List<DemoDoctorOption> doctors,
      List<DemoPatientOption> patients) {}

  public record DemoAppointmentSummary(
      String id,
      String mode,
      String status,
      String startAt,
      String endAt,
      String doctorId,
      String patientId,
      String patientLabel,
      String scenario,
      String telehealthSessionId,
      String telehealthStatus,
      Integer queuePosition) {}

  public record DemoResetResult(
      String resetAt,
      String doctorId,
      String doctorName,
      String primaryPatientId,
      String primaryPatientLabel,
      String videoCallAppointmentId,
      String videoCallSessionId,
      String videoCallWindowEndsAt,
      int createdAppointments,
      int futureSlotsCreated,
      List<DemoAppointmentSummary> appointments) {}

  private record DoctorTarget(String id, String displayName) {}

  private record PatientTarget(String id, String label) {}

  private record SlotWindow(String slotId, Instant startAt, Instant endAt) {}

  private final Db db;
  private final Crypto crypto;
  private final Audit audit;
  private final ClinicHours clinicHours;
  private final Clock clock;
  private final String issuer;

  public DemoResetService(
      Db db,
      Crypto crypto,
      Audit audit,
      ClinicHours clinicHours,
      Clock clock,
      @Value("${clinic.issuer}") String issuer) {
    this.db = db;
    this.crypto = crypto;
    this.audit = audit;
    this.clinicHours = clinicHours;
    this.clock = clock;
    this.issuer = issuer;
  }

  public DemoStatus status(Access.Actor actor) {
    actor.require("ADMINISTRATOR");
    return new DemoStatus(
        true,
        DEFAULT_DOCTOR_ID,
        DEFAULT_PATIENT_ID,
        "patient@example.test",
        "patient2@example.test",
        listDemoDoctors(),
        listDemoPatients());
  }

  @Transactional
  public DemoResetResult reset(
      Access.Actor actor, String requestedDoctorId, String requestedPatientQuery) {
    actor.require("ADMINISTRATOR");

    ensureBaseDemoAccounts();
    DoctorTarget targetDoctor = resolveDoctor(requestedDoctorId);
    PatientTarget primaryPatient = resolvePrimaryPatient(requestedPatientQuery);
    PatientTarget secondaryPatient = resolveSecondaryPatient(primaryPatient.id());

    Instant now = clock.instant();
    Instant nowMin = now.truncatedTo(ChronoUnit.MINUTES);
    cleanupOperationalTables(now, targetDoctor.id());

    ZonedDateTime vnNow = nowMin.atZone(ScheduleService.ZONE);
    LocalDate today = vnNow.toLocalDate();
    Instant dayStart = today.atStartOfDay(ScheduleService.ZONE).toInstant();
    Instant dayEnd = today.plusDays(1).atStartOfDay(ScheduleService.ZONE).toInstant();

    List<DemoAppointmentSummary> summaries = new ArrayList<>();

    // 1. Video call ready immediately: CONFIRMED REMOTE inside [start, start + 15m) with WAITING session.
    Instant videoPreferred =
        vnNow.toLocalTime().isBefore(LocalTime.of(0, 1)) ? nowMin : nowMin.minusSeconds(60);
    SlotWindow videoSlot = ensureSlot(targetDoctor.id(), videoPreferred, 15, "REMOTE", true);
    String videoApptId =
        insertAppointment(
            primaryPatient.id(),
            targetDoctor.id(),
            videoSlot,
            "REMOTE",
            "CONFIRMED",
            0,
            null,
            null);
    String videoSessionId = Db.id();
    db.update(
        "INSERT INTO telehealth_session(id,appointment_id,status,version,patient_consented_at)"
            + " VALUES(?,?,'WAITING',1,?)",
        videoSessionId,
        videoApptId,
        nowMin);
    summaries.add(
        new DemoAppointmentSummary(
            videoApptId,
            "REMOTE",
            "CONFIRMED",
            videoSlot.startAt().toString(),
            videoSlot.endAt().toString(),
            targetDoctor.id(),
            primaryPatient.id(),
            primaryPatient.label(),
            "Video call sẵn sàng ngay (WAITING)",
            videoSessionId,
            "WAITING",
            null));

    // 2. Ready for Reception Check-in & Delay Notice right now (starts right after video window).
    Instant checkinPreferred =
        sameDayStart(
            videoSlot.endAt(),
            20,
            videoSlot.startAt().minusSeconds(20 * 60L),
            dayStart,
            dayEnd);
    SlotWindow checkinSlot = ensureSlot(targetDoctor.id(), checkinPreferred, 20, "IN_PERSON");
    Instant earlierAnchor =
        checkinSlot.startAt().isBefore(videoSlot.startAt())
            ? checkinSlot.startAt()
            : videoSlot.startAt();
    Instant laterAnchor =
        checkinSlot.endAt().isAfter(videoSlot.endAt()) ? checkinSlot.endAt() : videoSlot.endAt();
    String checkinApptId =
        insertAppointment(
            secondaryPatient.id(),
            targetDoctor.id(),
            checkinSlot,
            "IN_PERSON",
            "CONFIRMED",
            0,
            null,
            null);
    summaries.add(
        new DemoAppointmentSummary(
            checkinApptId,
            "IN_PERSON",
            "CONFIRMED",
            checkinSlot.startAt().toString(),
            checkinSlot.endAt().toString(),
            targetDoctor.id(),
            secondaryPatient.id(),
            secondaryPatient.label(),
            "Sẵn sàng Check-in & báo chậm",
            null,
            null,
            null));

    // 3. Checked-in & queued at #1 waiting to be called by doctor/receptionist.
    Instant queuedPreferred =
        sameDayStart(
            earlierAnchor.minusSeconds(20 * 60L),
            20,
            laterAnchor,
            dayStart,
            dayEnd);
    SlotWindow queuedSlot = ensureSlot(targetDoctor.id(), queuedPreferred, 20, "IN_PERSON");
    String queuedApptId =
        insertAppointment(
            primaryPatient.id(),
            targetDoctor.id(),
            queuedSlot,
            "IN_PERSON",
            "CHECKED_IN",
            1,
            null,
            null);
    LocalDate queueDate = queuedSlot.startAt().atZone(ScheduleService.ZONE).toLocalDate();
    db.update(
        "INSERT INTO queue_ticket(id,appointment_id,doctor_id,queue_date,position,status,version,created_at)"
            + " VALUES(?,?,?,?,1,'WAITING',0,?)",
        Db.id(),
        queuedApptId,
        targetDoctor.id(),
        java.sql.Date.valueOf(queueDate),
        nowMin);
    summaries.add(
        new DemoAppointmentSummary(
            queuedApptId,
            "IN_PERSON",
            "CHECKED_IN",
            queuedSlot.startAt().toString(),
            queuedSlot.endAt().toString(),
            targetDoctor.id(),
            primaryPatient.id(),
            primaryPatient.label(),
            "Đã check-in — hàng đợi #1 chờ gọi",
            null,
            null,
            1));

    // 4. In-Progress Remote encounter awaiting Final medical record & Rx (session already ENDED).
    Instant inProgPreferred =
        sameDayStart(
            earlierAnchor.minusSeconds(45 * 60L),
            20,
            laterAnchor.plusSeconds(20 * 60L),
            dayStart,
            dayEnd);
    SlotWindow inProgSlot = ensureSlot(targetDoctor.id(), inProgPreferred, 20, "REMOTE");
    String inProgApptId =
        insertAppointment(
            secondaryPatient.id(),
            targetDoctor.id(),
            inProgSlot,
            "REMOTE",
            "IN_PROGRESS",
            2,
            null,
            null);
    String inProgEncounterId = Db.id();
    db.update(
        "INSERT INTO encounter(id,appointment_id,status,started_at) VALUES(?,?,'IN_PROGRESS',?)",
        inProgEncounterId,
        inProgApptId,
        inProgSlot.startAt());
    String endedSessionId = Db.id();
    db.update(
        "INSERT INTO telehealth_session(id,appointment_id,status,version,patient_consented_at,ended_at)"
            + " VALUES(?,?,'ENDED',2,?,?)",
        endedSessionId,
        inProgApptId,
        inProgSlot.startAt(),
        inProgSlot.startAt().plusSeconds(15 * 60L));
    summaries.add(
        new DemoAppointmentSummary(
            inProgApptId,
            "REMOTE",
            "IN_PROGRESS",
            inProgSlot.startAt().toString(),
            inProgSlot.endAt().toString(),
            targetDoctor.id(),
            secondaryPatient.id(),
            secondaryPatient.label(),
            "Đang khám — chờ chốt bệnh án & kê đơn",
            endedSessionId,
            "ENDED",
            null));

    // 5. Completed with FINAL medical record & ISSUED prescription (reuse if already retained today).
    var existingCompleted =
        db.list(
            "SELECT a.id, a.mode, a.status, a.start_at, a.end_at"
                + " FROM appointment a JOIN encounter e ON e.appointment_id=a.id"
                + " WHERE a.patient_id=? AND a.doctor_id=? AND a.status='COMPLETED'"
                + " AND a.start_at>=? AND a.start_at<?"
                + " AND EXISTS (SELECT 1 FROM medical_record mr WHERE mr.encounter_id=e.id AND mr.status='FINAL')"
                + " ORDER BY a.start_at DESC LIMIT 1",
            primaryPatient.id(),
            targetDoctor.id(),
            dayStart,
            dayEnd);
    if (!existingCompleted.isEmpty()) {
      var retained = existingCompleted.getFirst();
      summaries.add(
          new DemoAppointmentSummary(
              retained.get("id").toString(),
              retained.get("mode").toString(),
              "COMPLETED",
              Db.instant(retained, "startAt").toString(),
              Db.instant(retained, "endAt").toString(),
              targetDoctor.id(),
              primaryPatient.id(),
              primaryPatient.label(),
              "Hoàn tất kèm bệnh án FINAL & đơn thuốc",
              null,
              null,
              null));
    } else {
      Instant completedPreferred =
          sameDayStart(
              earlierAnchor.minusSeconds(75 * 60L),
              20,
              laterAnchor.plusSeconds(40 * 60L),
              dayStart,
              dayEnd);
      SlotWindow completedSlot =
          ensureSlot(targetDoctor.id(), completedPreferred, 20, "IN_PERSON");
      String completedApptId =
          insertAppointment(
              primaryPatient.id(),
              targetDoctor.id(),
              completedSlot,
              "IN_PERSON",
              "COMPLETED",
              4,
              null,
              null);
      String completedEncounterId = Db.id();
      db.update(
          "INSERT INTO encounter(id,appointment_id,status,started_at,completed_at)"
              + " VALUES(?,?,'COMPLETED',?,?)",
          completedEncounterId,
          completedApptId,
          completedSlot.startAt(),
          completedSlot.endAt());
      db.update(
          "INSERT INTO medical_record(id,encounter_id,version,status,content_encrypted,created_at)"
              + " VALUES(?,?,1,'FINAL',?,?)",
          Db.id(),
          completedEncounterId,
          crypto.encrypt(DEMO_RECORD_CONTENT),
          completedSlot.endAt());
      db.update(
          "INSERT INTO prescription(id,encounter_id,version,status,items_encrypted,created_at,issued_at)"
              + " VALUES(?,?,1,'ISSUED',?,?,?)",
          Db.id(),
          completedEncounterId,
          crypto.encrypt(DEMO_RX_ITEMS),
          completedSlot.endAt(),
          completedSlot.endAt());
      summaries.add(
          new DemoAppointmentSummary(
              completedApptId,
              "IN_PERSON",
              "COMPLETED",
              completedSlot.startAt().toString(),
              completedSlot.endAt().toString(),
              targetDoctor.id(),
              primaryPatient.id(),
              primaryPatient.label(),
              "Hoàn tất kèm bệnh án FINAL & đơn thuốc",
              null,
              null,
              null));
    }

    // 6. Cancelled appointment with reason.
    Instant cancelPreferred =
        sameDayStart(
            earlierAnchor.minusSeconds(100 * 60L),
            20,
            laterAnchor.plusSeconds(60 * 60L),
            dayStart,
            dayEnd);
    SlotWindow cancelSlot = ensureSlot(targetDoctor.id(), cancelPreferred, 20, "IN_PERSON");
    String cancelApptId =
        insertAppointment(
            secondaryPatient.id(),
            targetDoctor.id(),
            cancelSlot,
            "IN_PERSON",
            "CANCELLED",
            1,
            "Bận việc đột xuất",
            null);
    summaries.add(
        new DemoAppointmentSummary(
            cancelApptId,
            "IN_PERSON",
            "CANCELLED",
            cancelSlot.startAt().toString(),
            cancelSlot.endAt().toString(),
            targetDoctor.id(),
            secondaryPatient.id(),
            secondaryPatient.label(),
            "Đã hủy lịch (có lý do)",
            null,
            null,
            null));

    // 7. No-Show appointment.
    Instant noShowPreferred =
        sameDayStart(
            earlierAnchor.minusSeconds(125 * 60L),
            20,
            laterAnchor.plusSeconds(80 * 60L),
            dayStart,
            dayEnd);
    SlotWindow noShowSlot = ensureSlot(targetDoctor.id(), noShowPreferred, 20, "IN_PERSON");
    String noShowApptId =
        insertAppointment(
            secondaryPatient.id(),
            targetDoctor.id(),
            noShowSlot,
            "IN_PERSON",
            "NO_SHOW",
            1,
            null,
            "PATIENT_ABSENT");
    summaries.add(
        new DemoAppointmentSummary(
            noShowApptId,
            "IN_PERSON",
            "NO_SHOW",
            noShowSlot.startAt().toString(),
            noShowSlot.endAt().toString(),
            targetDoctor.id(),
            secondaryPatient.id(),
            secondaryPatient.label(),
            "Vắng mặt (No-show)",
            null,
            null,
            null));

    // 8. Seed 7 days of future bookable shifts + 1 upcoming REMOTE appointment (>2h ahead).
    int futureSlotsCreated = seedFutureShifts(targetDoctor.id(), today);
    Instant minUpcoming = nowMin.plusSeconds(3 * 3600L);
    SlotWindow upcomingSlot = pickUpcomingRemoteSlot(targetDoctor.id(), today, minUpcoming);
    String upcomingApptId =
        insertAppointment(
            primaryPatient.id(),
            targetDoctor.id(),
            upcomingSlot,
            "REMOTE",
            "CONFIRMED",
            0,
            null,
            null);
    summaries.add(
        new DemoAppointmentSummary(
            upcomingApptId,
            "REMOTE",
            "CONFIRMED",
            upcomingSlot.startAt().toString(),
            upcomingSlot.endAt().toString(),
            targetDoctor.id(),
            primaryPatient.id(),
            primaryPatient.label(),
            "Lịch từ xa sắp tới (>2h) — test đổi/hủy lịch",
            null,
            null,
            null));

    audit.record(actor.id(), "DEMO_DATA_RESET", targetDoctor.id());

    return new DemoResetResult(
        now.toString(),
        targetDoctor.id(),
        targetDoctor.displayName(),
        primaryPatient.id(),
        primaryPatient.label(),
        videoApptId,
        videoSessionId,
        videoSlot.startAt().plusSeconds(900).toString(),
        summaries.size(),
        futureSlotsCreated,
        summaries);
  }

  private void ensureBaseDemoAccounts() {
    String[] names = {"admin", "doctor", "patient", "patient2", "receptionist", "auditor"};
    String[] roles = {
      "ADMINISTRATOR", "DOCTOR", "PATIENT", "PATIENT", "RECEPTIONIST", "AUDITOR"
    };
    for (int i = 0; i < names.length; i++) {
      String id = String.format("00000000-0000-0000-0000-%012d", i + 1);
      String username = names[i];
      String email = username + "@example.test";
      String emailHash = crypto.hash(email);
      int inserted =
          db.update(
              "INSERT IGNORE INTO"
                  + " user_account(id,issuer,subject,display_name,username,email_encrypted,email_hash,staff)"
                  + " VALUES(?,?,?,?,?,?,?,?)",
              id,
              issuer,
              id,
              username,
              username,
              crypto.encrypt(email),
              emailHash,
              !roles[i].equals("PATIENT"));
      if (inserted == 0) {
        db.update(
            "UPDATE user_account SET username=? WHERE issuer=? AND subject=? AND username IS NULL",
            username,
            issuer,
            id);
        db.update(
            "UPDATE user_account SET email_hash=? WHERE issuer=? AND subject=? AND email_hash IS NULL",
            emailHash,
            issuer,
            id);
      }
      if (inserted == 1) db.update("INSERT INTO user_role VALUES(?,?)", id, roles[i]);
      if (roles[i].equals("PATIENT")) db.update("INSERT IGNORE INTO patient VALUES(?,?)", id, id);
    }
    db.update(
        "INSERT IGNORE INTO specialty(id,name) VALUES(?,'General practice')", DEFAULT_SPECIALTY_ID);
    db.update(
        "INSERT IGNORE INTO doctor(id,user_id) VALUES(?,?)",
        DEFAULT_DOCTOR_ID,
        DEFAULT_DOCTOR_USER_ID);
    db.update(
        "INSERT IGNORE INTO doctor_specialty VALUES(?,?)", DEFAULT_DOCTOR_ID, DEFAULT_SPECIALTY_ID);
    db.update(
        "UPDATE user_account SET active=TRUE WHERE id IN (?,?,?,?)",
        DEFAULT_ADMIN_ID,
        DEFAULT_DOCTOR_USER_ID,
        DEFAULT_PATIENT_ID,
        DEFAULT_PATIENT2_ID);
    db.update("UPDATE doctor SET active=TRUE WHERE id=?", DEFAULT_DOCTOR_ID);
  }

  private DoctorTarget resolveDoctor(String requestedDoctorId) {
    if (requestedDoctorId != null && !requestedDoctorId.isBlank()) {
      var rows =
          db.list(
              "SELECT d.id, d.active, u.active AS account_active, u.display_name FROM doctor d"
                  + " JOIN user_account u ON u.id=d.user_id WHERE d.id=?",
              requestedDoctorId.strip());
      Problem.require(!rows.isEmpty(), 404, "Doctor not found");
      var row = rows.getFirst();
      Problem.require(isEnabled(row.get("active")), 409, "Doctor inactive");
      Problem.require(isEnabled(row.get("accountActive")), 409, "Doctor account is disabled");
      return new DoctorTarget(row.get("id").toString(), row.get("displayName").toString());
    }
    var preferred =
        db.list(
            "SELECT d.id, u.display_name FROM doctor d JOIN user_account u ON u.id=d.user_id"
                + " WHERE d.id=? AND d.active=TRUE AND u.active=TRUE",
            DEFAULT_DOCTOR_ID);
    if (!preferred.isEmpty()) {
      var row = preferred.getFirst();
      return new DoctorTarget(row.get("id").toString(), row.get("displayName").toString());
    }
    var activeDoctors =
        db.list(
            "SELECT d.id, u.display_name FROM doctor d JOIN user_account u ON u.id=d.user_id"
                + " WHERE d.active=TRUE AND u.active=TRUE ORDER BY u.display_name, d.id LIMIT 1");
    Problem.require(!activeDoctors.isEmpty(), 409, "No active doctor available");
    var row = activeDoctors.getFirst();
    return new DoctorTarget(row.get("id").toString(), row.get("displayName").toString());
  }

  private PatientTarget resolvePrimaryPatient(String requestedPatientQuery) {
    if (requestedPatientQuery == null || requestedPatientQuery.isBlank()) {
      return loadPatientById(DEFAULT_PATIENT_ID);
    }
    String q = requestedPatientQuery.strip();
    String baseSql =
        "SELECT p.id, u.display_name, u.username, u.active"
            + " FROM user_account u JOIN patient p ON p.user_id=u.id"
            + " WHERE EXISTS (SELECT 1 FROM user_role r WHERE r.user_id=u.id AND r.role='PATIENT')"
            + " AND ";
    List<Map<String, Object>> rows;
    UUID parsedUuid = parseUuidOrNull(q);
    if (parsedUuid != null) {
      String id = parsedUuid.toString();
      rows = db.list(baseSql + "(u.id=? OR p.id=?) LIMIT 2", id, id);
    } else {
      String email = normalizeEmailOrNull(q);
      if (email != null) {
        rows = db.list(baseSql + "u.email_hash=? LIMIT 2", crypto.hash(email));
      } else {
        String phone = normalizePhoneOrNull(q);
        if (phone != null) {
          rows = db.list(baseSql + "u.phone_hash=? LIMIT 2", crypto.hash(phone));
        } else {
          rows = db.list(baseSql + "LOWER(u.username)=? LIMIT 2", q.toLowerCase(Locale.ROOT));
        }
      }
    }
    Problem.require(!rows.isEmpty(), 404, "Patient account not found");
    Problem.require(rows.size() == 1, 409, "Multiple accounts match; use exact account ID");
    var row = rows.getFirst();
    Problem.require(isEnabled(row.get("active")), 409, "Patient account is disabled");
    return toPatientTarget(row);
  }

  private PatientTarget resolveSecondaryPatient(String primaryPatientId) {
    String candidate =
        DEFAULT_PATIENT2_ID.equals(primaryPatientId) ? DEFAULT_PATIENT_ID : DEFAULT_PATIENT2_ID;
    var rows =
        db.list(
            "SELECT p.id, u.display_name, u.username, u.active"
                + " FROM user_account u JOIN patient p ON p.user_id=u.id WHERE p.id=?",
            candidate);
    if (!rows.isEmpty() && isEnabled(rows.getFirst().get("active"))) {
      return toPatientTarget(rows.getFirst());
    }
    return loadPatientById(primaryPatientId);
  }

  private PatientTarget loadPatientById(String patientId) {
    var row =
        db.one(
            "SELECT p.id, u.display_name, u.username FROM patient p"
                + " JOIN user_account u ON u.id=p.user_id WHERE p.id=?",
            patientId);
    return toPatientTarget(row);
  }

  private static PatientTarget toPatientTarget(Map<String, Object> row) {
    String id = row.get("id").toString();
    String displayName = Objects.toString(row.get("displayName"), "patient");
    String username = row.get("username") == null ? "" : row.get("username").toString().strip();
    String label =
        username.isEmpty() || displayName.equalsIgnoreCase(username)
            ? displayName
            : displayName + " (" + username + ")";
    return new PatientTarget(id, label);
  }

  private List<DemoDoctorOption> listDemoDoctors() {
    var rows =
        db.list(
            "SELECT d.id, d.user_id, d.active, u.display_name, u.username,"
                + " u.email_encrypted, u.phone_encrypted, u.active AS account_active"
                + " FROM doctor d"
                + " JOIN user_account u ON u.id=d.user_id"
                + " ORDER BY CASE WHEN d.id=? THEN 0 ELSE 1 END,"
                + " d.active DESC, u.active DESC, u.display_name, d.id"
                + " LIMIT 100",
            DEFAULT_DOCTOR_ID);
    Map<String, List<String>> specialtiesByDoctor = new HashMap<>();
    if (!rows.isEmpty()) {
      var specRows =
          db.list(
              "SELECT ds.doctor_id, s.name FROM doctor_specialty ds"
                  + " JOIN specialty s ON s.id=ds.specialty_id"
                  + " ORDER BY s.name");
      for (var sr : specRows) {
        String docId = sr.get("doctorId").toString();
        String name = normalizeBlankToNull(sr.get("name"));
        if (name != null) {
          specialtiesByDoctor.computeIfAbsent(docId, k -> new ArrayList<>()).add(name);
        }
      }
    }
    List<DemoDoctorOption> out = new ArrayList<>(rows.size());
    for (var row : rows) {
      String id = row.get("id").toString();
      String userId = row.get("userId").toString();
      String displayName = normalizeBlankToNull(row.get("displayName"));
      if (displayName == null) displayName = "doctor";
      String username = normalizeBlankToNull(row.get("username"));
      String email = crypto.decryptOrNull(row.get("emailEncrypted"));
      String phone = crypto.decryptOrNull(row.get("phoneEncrypted"));
      boolean active = isEnabled(row.get("active"));
      boolean accountActive = isEnabled(row.get("accountActive"));
      boolean demoAccount = DEFAULT_DOCTOR_ID.equals(id);
      List<String> specialties = specialtiesByDoctor.getOrDefault(id, List.of());
      out.add(
          new DemoDoctorOption(
              id,
              userId,
              displayName,
              username,
              email,
              phone,
              specialties,
              active,
              accountActive,
              demoAccount));
    }
    return out;
  }

  private List<DemoPatientOption> listDemoPatients() {
    var rows =
        db.list(
            "SELECT p.id, u.display_name, u.username, u.email_encrypted, u.phone_encrypted, u.active"
                + " FROM patient p"
                + " JOIN user_account u ON u.id=p.user_id"
                + " WHERE EXISTS (SELECT 1 FROM user_role r WHERE r.user_id=u.id AND r.role='PATIENT')"
                + " ORDER BY CASE WHEN p.id=? THEN 0 WHEN p.id=? THEN 1 ELSE 2 END,"
                + " u.active DESC, u.display_name, p.id"
                + " LIMIT 100",
            DEFAULT_PATIENT_ID,
            DEFAULT_PATIENT2_ID);
    List<DemoPatientOption> out = new ArrayList<>(rows.size());
    for (var row : rows) {
      String id = row.get("id").toString();
      String displayName = normalizeBlankToNull(row.get("displayName"));
      if (displayName == null) displayName = "patient";
      String username = normalizeBlankToNull(row.get("username"));
      String email = crypto.decryptOrNull(row.get("emailEncrypted"));
      String phone = crypto.decryptOrNull(row.get("phoneEncrypted"));
      boolean active = isEnabled(row.get("active"));
      boolean demoAccount = DEFAULT_PATIENT_ID.equals(id) || DEFAULT_PATIENT2_ID.equals(id);
      out.add(new DemoPatientOption(id, displayName, username, email, phone, active, demoAccount));
    }
    return out;
  }

  private static String normalizeBlankToNull(Object raw) {
    if (raw == null) return null;
    String s = raw.toString().strip();
    return s.isEmpty() ? null : s;
  }

  private void cleanupOperationalTables(Instant now, String targetDoctorId) {
    // Never delete from audit_event, audit_archive_batch, medical_record, or prescription
    // because those tables are protected by MySQL append-only BEFORE DELETE triggers.
    db.update("DELETE FROM telehealth_signal");
    db.update("DELETE FROM telehealth_token");
    db.update("DELETE FROM queue_ticket");
    db.update("DELETE FROM notification_job");
    db.update("DELETE FROM idempotency_record");

    db.update(
        "DELETE FROM encounter"
            + " WHERE NOT EXISTS (SELECT 1 FROM medical_record mr WHERE mr.encounter_id=encounter.id)"
            + " AND NOT EXISTS (SELECT 1 FROM prescription p WHERE p.encounter_id=encounter.id)");
    db.update(
        "UPDATE encounter SET status='COMPLETED', completed_at=COALESCE(completed_at,?)"
            + " WHERE status='IN_PROGRESS'",
        now);

    db.update(
        "DELETE FROM telehealth_session"
            + " WHERE NOT EXISTS (SELECT 1 FROM encounter e WHERE e.appointment_id=telehealth_session.appointment_id)");
    db.update(
        "UPDATE telehealth_session SET status='ENDED', ended_at=COALESCE(ended_at,?), version=version+1"
            + " WHERE status NOT IN ('ENDED','CANCELLED')",
        now);

    db.update(
        "DELETE FROM appointment"
            + " WHERE NOT EXISTS (SELECT 1 FROM encounter e WHERE e.appointment_id=appointment.id)");
    db.update(
        "UPDATE appointment SET status='COMPLETED', version=version+1"
            + " WHERE status IN ('CONFIRMED','CHECKED_IN','IN_PROGRESS')");

    db.update("DELETE FROM time_off WHERE doctor_id=? AND end_at>?", targetDoctorId, now);
    db.update("DELETE FROM slot WHERE NOT EXISTS (SELECT 1 FROM appointment a WHERE a.slot_id=slot.id)");
    db.update(
        "DELETE FROM availability"
            + " WHERE NOT EXISTS (SELECT 1 FROM slot s WHERE s.availability_id=availability.id)");
  }

  private SlotWindow ensureSlot(
      String doctorId, Instant preferredStart, int durationMin, String mode) {
    return ensureSlot(doctorId, preferredStart, durationMin, mode, false);
  }

  private SlotWindow ensureSlot(
      String doctorId,
      Instant preferredStart,
      int durationMin,
      String mode,
      boolean shiftBackward) {
    long durationSec = durationMin * 60L;
    Instant candidateStart = preferredStart;
    for (int attempt = 0; attempt < 20; attempt++) {
      Instant candidateEnd = candidateStart.plusSeconds(durationSec);
      var existing =
          db.list(
              "SELECT id, mode FROM slot WHERE doctor_id=? AND start_at=? AND end_at=?",
              doctorId,
              candidateStart,
              candidateEnd);
      if (existing.isEmpty()) {
        String availId = Db.id();
        String slotId = Db.id();
        db.update(
            "INSERT INTO availability(id,doctor_id,start_at,end_at,slot_minutes,mode)"
                + " VALUES(?,?,?,?,?,?)",
            availId,
            doctorId,
            candidateStart,
            candidateEnd,
            durationMin,
            mode);
        db.update(
            "INSERT INTO slot(id,availability_id,doctor_id,start_at,end_at,mode)"
                + " VALUES(?,?,?,?,?,?)",
            slotId,
            availId,
            doctorId,
            candidateStart,
            candidateEnd,
            mode);
        return new SlotWindow(slotId, candidateStart, candidateEnd);
      }
      var slotRow = existing.getFirst();
      if (mode.equals(slotRow.get("mode"))) {
        return new SlotWindow(slotRow.get("id").toString(), candidateStart, candidateEnd);
      }
      candidateStart =
          shiftBackward ? candidateStart.minusSeconds(60) : candidateStart.plusSeconds(60);
    }
    throw new Problem(409, "Could not allocate demo slot");
  }

  private String insertAppointment(
      String patientId,
      String doctorId,
      SlotWindow slot,
      String mode,
      String status,
      int version,
      String cancellationReason,
      String noShowReason) {
    String id = Db.id();
    db.update(
        "INSERT INTO appointment(id,patient_id,doctor_id,slot_id,start_at,end_at,mode,status,"
            + "version,cancellation_reason,no_show_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        id,
        patientId,
        doctorId,
        slot.slotId(),
        slot.startAt(),
        slot.endAt(),
        mode,
        status,
        version,
        cancellationReason,
        noShowReason);
    return id;
  }

  private int seedFutureShifts(String doctorId, LocalDate today) {
    List<ClinicHours.DayHours> week = clinicHours.read().days();
    List<ClinicHours.Holiday> holidays = clinicHours.holidays();
    int created = 0;

    for (int offset = 1; offset <= 7; offset++) {
      LocalDate day = today.plusDays(offset);
      ClinicHours.Holiday holiday =
          holidays.stream().filter(h -> coversHoliday(h, day)).findFirst().orElse(null);
      String opensAt;
      String closesAt;
      if (holiday != null) {
        if (holiday.closed()) continue;
        opensAt = holiday.opensAt();
        closesAt = holiday.closesAt();
      } else {
        ClinicHours.DayHours dh = week.get(day.getDayOfWeek().getValue() - 1);
        opensAt = dh.opensAt();
        closesAt = dh.closesAt();
      }
      if (opensAt == null || closesAt == null) continue;
      LocalTime opening = LocalTime.parse(opensAt);
      LocalTime closing = LocalTime.parse(closesAt);

      created += seedShift(doctorId, day, opening, closing, LocalTime.of(8, 0), LocalTime.NOON, "IN_PERSON");
      created += seedShift(doctorId, day, opening, closing, LocalTime.of(13, 0), LocalTime.of(17, 0), "REMOTE");
    }
    return created;
  }

  private int seedShift(
      String doctorId,
      LocalDate day,
      LocalTime opening,
      LocalTime closing,
      LocalTime shiftFrom,
      LocalTime shiftTo,
      String mode) {
    LocalTime from = opening.isAfter(shiftFrom) ? opening : shiftFrom;
    LocalTime to = closing.isBefore(shiftTo) ? closing : shiftTo;
    if (!from.isBefore(to)) return 0;

    Instant start = day.atTime(from).atZone(ScheduleService.ZONE).toInstant();
    Instant rawEnd = day.atTime(to).atZone(ScheduleService.ZONE).toInstant();
    long minutes = Duration.between(start, rawEnd).toMinutes();
    if (minutes < 20) return 0;
    Instant alignedEnd = start.plusSeconds((minutes / 20) * 20L * 60L);

    var overlapping =
        db.list(
            "SELECT id, mode, start_at, end_at FROM availability"
                + " WHERE doctor_id=? AND start_at<? AND end_at>?",
            doctorId,
            alignedEnd,
            start);
    String availId = null;
    if (overlapping.isEmpty()) {
      availId = Db.id();
      db.update(
          "INSERT INTO availability(id,doctor_id,start_at,end_at,slot_minutes,mode)"
              + " VALUES(?,?,?,?,20,?)",
          availId,
          doctorId,
          start,
          alignedEnd,
          mode);
    } else {
      for (var existing : overlapping) {
        if (mode.equals(existing.get("mode"))
            && !Db.instant(existing, "startAt").isAfter(start)
            && !Db.instant(existing, "endAt").isBefore(alignedEnd)) {
          availId = existing.get("id").toString();
          break;
        }
      }
      if (availId == null) return 0;
    }

    int count = 0;
    for (Instant t = start; t.isBefore(alignedEnd); t = t.plusSeconds(20 * 60L)) {
      Instant slotEnd = t.plusSeconds(20 * 60L);
      if (db.count(
              "SELECT COUNT(*) FROM slot WHERE doctor_id=? AND start_at<? AND end_at>?",
              doctorId,
              slotEnd,
              t)
          == 0) {
        db.update(
            "INSERT INTO slot(id,availability_id,doctor_id,start_at,end_at,mode)"
                + " VALUES(?,?,?,?,?,?)",
            Db.id(),
            availId,
            doctorId,
            t,
            slotEnd,
            mode);
        count++;
      }
    }
    return count;
  }

  private SlotWindow pickUpcomingRemoteSlot(String doctorId, LocalDate today, Instant minStart) {
    Instant tomorrow14 = today.plusDays(1).atTime(14, 0).atZone(ScheduleService.ZONE).toInstant();
    Instant searchFrom = tomorrow14.isAfter(minStart) ? tomorrow14 : minStart;
    var candidates =
        db.list(
            "SELECT s.id, s.start_at, s.end_at FROM slot s"
                + " WHERE s.doctor_id=? AND s.mode='REMOTE' AND s.start_at>=?"
                + " AND NOT EXISTS ("
                + "   SELECT 1 FROM appointment a WHERE a.doctor_id=? AND a.status IN ('CONFIRMED','CHECKED_IN','IN_PROGRESS')"
                + "   AND a.start_at<s.end_at AND a.end_at>s.start_at)"
                + " ORDER BY s.start_at LIMIT 1",
            doctorId,
            searchFrom,
            doctorId);
    if (!candidates.isEmpty()) {
      var row = candidates.getFirst();
      return new SlotWindow(
          row.get("id").toString(), Db.instant(row, "startAt"), Db.instant(row, "endAt"));
    }
    var fallbackCandidates =
        db.list(
            "SELECT s.id, s.start_at, s.end_at FROM slot s"
                + " WHERE s.doctor_id=? AND s.mode='REMOTE' AND s.start_at>=?"
                + " AND NOT EXISTS ("
                + "   SELECT 1 FROM appointment a WHERE a.doctor_id=? AND a.status IN ('CONFIRMED','CHECKED_IN','IN_PROGRESS')"
                + "   AND a.start_at<s.end_at AND a.end_at>s.start_at)"
                + " ORDER BY s.start_at LIMIT 1",
            doctorId,
            minStart,
            doctorId);
    if (!fallbackCandidates.isEmpty()) {
      var row = fallbackCandidates.getFirst();
      return new SlotWindow(
          row.get("id").toString(), Db.instant(row, "startAt"), Db.instant(row, "endAt"));
    }
    return ensureSlot(doctorId, searchFrom.truncatedTo(ChronoUnit.MINUTES), 20, "REMOTE");
  }

  private static Instant sameDayStart(
      Instant preferred, int durationMin, Instant fallback, Instant dayStart, Instant dayEnd) {
    long durSec = durationMin * 60L;
    if (!preferred.isBefore(dayStart) && !preferred.plusSeconds(durSec).isAfter(dayEnd)) {
      return preferred;
    }
    if (!fallback.isBefore(dayStart) && !fallback.plusSeconds(durSec).isAfter(dayEnd)) {
      return fallback;
    }
    Instant clamped = fallback.isBefore(dayStart) ? dayStart : dayEnd.minusSeconds(durSec);
    return clamped.isBefore(dayStart) ? dayStart : clamped;
  }

  private static boolean coversHoliday(ClinicHours.Holiday holiday, LocalDate day) {
    return !day.isBefore(holiday.startDate()) && !day.isAfter(holiday.endDate());
  }

  private static boolean isEnabled(Object value) {
    return Boolean.TRUE.equals(value) || "1".equals(String.valueOf(value));
  }

  private static UUID parseUuidOrNull(String value) {
    try {
      UUID uuid = UUID.fromString(value);
      return uuid.toString().equalsIgnoreCase(value) ? uuid : null;
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }

  private static String normalizeEmailOrNull(String value) {
    if (value == null) return null;
    String normalized = value.strip().toLowerCase(Locale.ROOT);
    return normalized.length() <= 254 && EMAIL_PATTERN.matcher(normalized).matches()
        ? normalized
        : null;
  }

  private static String normalizePhoneOrNull(String value) {
    if (value == null) return null;
    String cleaned = value.strip().replaceAll("[\\s.\\-()]", "");
    if (cleaned.startsWith("+84")) cleaned = "0" + cleaned.substring(3);
    else if (cleaned.startsWith("84") && cleaned.length() == 11) cleaned = "0" + cleaned.substring(2);
    return VN_MOBILE_PHONE.matcher(cleaned).matches() ? cleaned : null;
  }
}
