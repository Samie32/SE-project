package com.clinic.config;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.clinic.audit.Audit;
import com.clinic.auth.Access;
import com.clinic.availability.ClinicHours;
import com.clinic.common.Crypto;
import com.clinic.common.Db;
import com.clinic.common.Problem;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.security.oauth2.jwt.Jwt;

class DemoResetServiceTest {
  private static final String ISSUER = "http://localhost:8180/realms/clinic";
  private static final Access.Actor ADMIN =
      new Access.Actor(DemoResetService.DEFAULT_ADMIN_ID, Set.of("ADMINISTRATOR"));
  private static final Access.Actor DOCTOR_ACTOR =
      new Access.Actor(DemoResetService.DEFAULT_DOCTOR_USER_ID, Set.of("DOCTOR"));
  private static final Crypto CRYPTO =
      new Crypto(Base64.getEncoder().encodeToString(new byte[32]));
  private static final Clock DAYTIME_CLOCK =
      Clock.fixed(Instant.parse("2026-12-01T08:30:25Z"), ZoneOffset.UTC); // 15:30:25 VN (Tuesday)

  private static ClinicHours.WeeklyHours standardWeek() {
    List<ClinicHours.DayHours> days = new ArrayList<>();
    for (int d = 1; d <= 6; d++) {
      days.add(new ClinicHours.DayHours(d, "08:00", "17:00"));
    }
    days.add(new ClinicHours.DayHours(7, null, null));
    return new ClinicHours.WeeklyHours(days);
  }

  private static ClinicHours.WeeklyHours allClosedWeek() {
    List<ClinicHours.DayHours> days = new ArrayList<>();
    for (int d = 1; d <= 7; d++) {
      days.add(new ClinicHours.DayHours(d, null, null));
    }
    return new ClinicHours.WeeklyHours(days);
  }

  private static void stubDefaultActorLookups(Db db) {
    when(db.list(contains("WHERE d.id=? AND d.active=TRUE"), eq(DemoResetService.DEFAULT_DOCTOR_ID)))
        .thenReturn(
            List.of(Map.of("id", DemoResetService.DEFAULT_DOCTOR_ID, "displayName", "doctor")));
    when(db.one(contains("WHERE p.id=?"), eq(DemoResetService.DEFAULT_PATIENT_ID)))
        .thenReturn(
            Map.of(
                "id",
                DemoResetService.DEFAULT_PATIENT_ID,
                "displayName",
                "patient",
                "username",
                "patient"));
    when(db.list(contains("WHERE p.id=?"), eq(DemoResetService.DEFAULT_PATIENT2_ID)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_PATIENT2_ID,
                    "displayName",
                    "patient2",
                    "username",
                    "patient2",
                    "active",
                    true)));
    when(db.list(contains("AND a.status='COMPLETED'"), any(), any(), any(), any()))
        .thenReturn(List.of());
    when(db.list(startsWith("SELECT id, mode FROM slot"), any(), any(), any()))
        .thenReturn(List.of());
    when(db.list(startsWith("SELECT id, mode, start_at, end_at FROM availability"), any(), any(), any()))
        .thenReturn(List.of());
    when(db.count(startsWith("SELECT COUNT(*) FROM slot"), any(), any(), any())).thenReturn(0L);
    when(db.list(contains("FROM doctor d"), eq(DemoResetService.DEFAULT_DOCTOR_ID)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_DOCTOR_ID,
                    "userId",
                    DemoResetService.DEFAULT_DOCTOR_USER_ID,
                    "active",
                    true,
                    "displayName",
                    "doctor",
                    "username",
                    "doctor",
                    "emailEncrypted",
                    CRYPTO.encrypt("doctor@example.test"),
                    "accountActive",
                    true),
                new HashMap<>(
                    Map.of(
                        "id",
                        "20000000-0000-0000-0000-000000000009",
                        "userId",
                        "00000000-0000-0000-0000-000000000009",
                        "active",
                        true,
                        "displayName",
                        "Đặng Bảo Ngọc",
                        "username",
                        "bs.ngoc",
                        "emailEncrypted",
                        CRYPTO.encrypt("ngoc.bs@clinic.test"),
                        "phoneEncrypted",
                        CRYPTO.encrypt("0912345678"),
                        "accountActive",
                        true))));
    when(db.list(contains("FROM doctor_specialty ds")))
        .thenReturn(
            List.of(
                Map.of(
                    "doctorId",
                    DemoResetService.DEFAULT_DOCTOR_ID,
                    "name",
                    "General practice"),
                Map.of(
                    "doctorId",
                    "20000000-0000-0000-0000-000000000009",
                    "name",
                    "Da liễu")));
    when(db.list(
            contains("FROM patient p"),
            eq(DemoResetService.DEFAULT_PATIENT_ID),
            eq(DemoResetService.DEFAULT_PATIENT2_ID)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_PATIENT_ID,
                    "displayName",
                    "patient",
                    "username",
                    "patient",
                    "emailEncrypted",
                    CRYPTO.encrypt("patient@example.test"),
                    "active",
                    true),
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_PATIENT2_ID,
                    "displayName",
                    "patient2",
                    "username",
                    "patient2",
                    "emailEncrypted",
                    CRYPTO.encrypt("patient2@example.test"),
                    "phoneEncrypted",
                    CRYPTO.encrypt("0901234567"),
                    "active",
                    true),
                Map.of(
                    "id",
                    "30000000-0000-0000-0000-000000000010",
                    "displayName",
                    "Nguyễn Văn An",
                    "username",
                    "an.nguyen",
                    "emailEncrypted",
                    CRYPTO.encrypt("an@gmail.com"),
                    "phoneEncrypted",
                    CRYPTO.encrypt("0987654321"),
                    "active",
                    true),
                new HashMap<>(
                    Map.of(
                        "id",
                        "30000000-0000-0000-0000-000000000011",
                        "displayName",
                        "  ",
                        "username",
                        "",
                        "active",
                        false))));
    when(db.list(startsWith("SELECT s.id, s.start_at, s.end_at FROM slot s"), any(), any(), any()))
        .thenReturn(List.of());
  }

  @Test
  void rejectsNonAdminAndSeedsAllSixStatusesWithImmediateVideoCall() {
    Db db = mock(Db.class);
    Audit audit = mock(Audit.class);
    ClinicHours hours = mock(ClinicHours.class);
    when(hours.read()).thenReturn(standardWeek());
    when(hours.holidays()).thenReturn(List.of());
    stubDefaultActorLookups(db);

    DemoResetService service =
        new DemoResetService(db, CRYPTO, audit, hours, DAYTIME_CLOCK, ISSUER);

    assertEquals(403, assertThrows(Problem.class, () -> service.status(DOCTOR_ACTOR)).status);
    assertEquals(
        403, assertThrows(Problem.class, () -> service.reset(DOCTOR_ACTOR, null, null)).status);

    var status = service.status(ADMIN);
    assertTrue(status.enabled());
    assertEquals(DemoResetService.DEFAULT_DOCTOR_ID, status.defaultDoctorId());
    assertEquals(DemoResetService.DEFAULT_PATIENT_ID, status.defaultPatientId());
    assertEquals(2, status.doctors().size());
    assertTrue(status.doctors().get(0).demoAccount());
    assertEquals("doctor", status.doctors().get(0).username());
    assertEquals("doctor@example.test", status.doctors().get(0).email());
    assertEquals(List.of("General practice"), status.doctors().get(0).specialties());
    assertFalse(status.doctors().get(1).demoAccount());
    assertEquals("bs.ngoc", status.doctors().get(1).username());
    assertEquals("ngoc.bs@clinic.test", status.doctors().get(1).email());
    assertEquals("0912345678", status.doctors().get(1).phone());
    assertEquals(List.of("Da liễu"), status.doctors().get(1).specialties());
    assertEquals(4, status.patients().size());
    assertTrue(status.patients().get(0).demoAccount());
    assertEquals("patient@example.test", status.patients().get(0).email());
    assertNull(status.patients().get(0).phone());
    assertTrue(status.patients().get(0).active());
    assertFalse(status.patients().get(2).demoAccount());
    assertEquals("Nguyễn Văn An", status.patients().get(2).displayName());
    assertEquals("an@gmail.com", status.patients().get(2).email());
    assertEquals("0987654321", status.patients().get(2).phone());
    assertEquals("an.nguyen", status.patients().get(2).username());
    assertTrue(status.patients().get(2).active());
    assertFalse(status.patients().get(3).demoAccount());
    assertEquals("patient", status.patients().get(3).displayName());
    assertNull(status.patients().get(3).username());
    assertFalse(status.patients().get(3).active());

    var result = service.reset(ADMIN, null, null);
    assertEquals(DemoResetService.DEFAULT_DOCTOR_ID, result.doctorId());
    assertEquals("doctor", result.doctorName());
    assertEquals(DemoResetService.DEFAULT_PATIENT_ID, result.primaryPatientId());
    assertEquals(8, result.createdAppointments());
    assertTrue(result.futureSlotsCreated() > 0);
    assertNotNull(result.videoCallAppointmentId());
    assertNotNull(result.videoCallSessionId());

    Instant videoEnd = Instant.parse(result.videoCallWindowEndsAt());
    assertEquals(Instant.parse("2026-12-01T08:44:00Z"), videoEnd);

    Set<String> statuses = new HashSet<>();
    for (var item : result.appointments()) {
      statuses.add(item.status());
    }
    assertEquals(
        Set.of("CONFIRMED", "CHECKED_IN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"),
        statuses);

    var videoItem =
        result.appointments().stream()
            .filter(a -> a.id().equals(result.videoCallAppointmentId()))
            .findFirst()
            .orElseThrow();
    assertEquals("REMOTE", videoItem.mode());
    assertEquals("CONFIRMED", videoItem.status());
    assertEquals("WAITING", videoItem.telehealthStatus());

    verify(db).update(startsWith("INSERT INTO medical_record"), any(), any(), any(), any());
    verify(db).update(startsWith("INSERT INTO prescription"), any(), any(), any(), any(), any());
    verify(audit).record(ADMIN.id(), "DEMO_DATA_RESET", DemoResetService.DEFAULT_DOCTOR_ID);
    assertAllSqlPlaceholdersMatch(db);
  }

  @Test
  void reusesExistingFinalCompletedAppointmentWithoutInsertingDuplicateImmutableRows() {
    Db db = mock(Db.class);
    Audit audit = mock(Audit.class);
    ClinicHours hours = mock(ClinicHours.class);
    when(hours.read()).thenReturn(standardWeek());
    when(hours.holidays())
        .thenReturn(
            List.of(
                new ClinicHours.Holiday(
                    "h1",
                    LocalDate.of(2026, 12, 2),
                    LocalDate.of(2026, 12, 2),
                    "Nghỉ bảo trì",
                    true,
                    null,
                    null),
                new ClinicHours.Holiday(
                    "h2",
                    LocalDate.of(2026, 12, 3),
                    LocalDate.of(2026, 12, 3),
                    "Mở nửa ngày",
                    false,
                    "13:00",
                    "15:00")));
    stubDefaultActorLookups(db);
    when(db.list(contains("AND a.status='COMPLETED'"), any(), any(), any(), any()))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    "retained-completed-id",
                    "mode",
                    "IN_PERSON",
                    "status",
                    "COMPLETED",
                    "startAt",
                    "2026-12-01T02:00:00Z",
                    "endAt",
                    "2026-12-01T02:20:00Z")));

    DemoResetService service =
        new DemoResetService(db, CRYPTO, audit, hours, DAYTIME_CLOCK, ISSUER);
    var result = service.reset(ADMIN, null, null);

    assertEquals(8, result.createdAppointments());
    assertTrue(
        result.appointments().stream()
            .anyMatch(a -> "retained-completed-id".equals(a.id()) && "COMPLETED".equals(a.status())));
    verify(db, never()).update(startsWith("INSERT INTO medical_record"), any());
    verify(db, never()).update(startsWith("INSERT INTO prescription"), any());
  }

  @Test
  void resolvesCustomDoctorAndPatientByUuidEmailPhoneOrUsernameAndValidatesErrors() {
    Db db = mock(Db.class);
    Audit audit = mock(Audit.class);
    ClinicHours hours = mock(ClinicHours.class);
    when(hours.read()).thenReturn(allClosedWeek());
    when(hours.holidays()).thenReturn(List.of());
    stubDefaultActorLookups(db);

    DemoResetService service =
        new DemoResetService(
            db,
            CRYPTO,
            audit,
            hours,
            Clock.fixed(Instant.parse("2026-12-01T17:00:15Z"), ZoneOffset.UTC), // 00:00:15 VN midnight
            ISSUER);

    // Custom doctor missing -> 404
    String customDocId = "20000000-0000-0000-0000-000000000009";
    when(db.list(contains("JOIN user_account u ON u.id=d.user_id WHERE d.id=?"), eq(customDocId)))
        .thenReturn(List.of());
    assertEquals(404, assertThrows(Problem.class, () -> service.reset(ADMIN, customDocId, null)).status);

    // Custom doctor inactive -> 409
    when(db.list(contains("JOIN user_account u ON u.id=d.user_id WHERE d.id=?"), eq(customDocId)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    customDocId,
                    "active",
                    false,
                    "accountActive",
                    true,
                    "displayName",
                    "BS Nghỉ")));
    assertEquals(409, assertThrows(Problem.class, () -> service.reset(ADMIN, customDocId, null)).status);

    // Custom doctor user account disabled -> 409
    when(db.list(contains("JOIN user_account u ON u.id=d.user_id WHERE d.id=?"), eq(customDocId)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    customDocId,
                    "active",
                    true,
                    "accountActive",
                    false,
                    "displayName",
                    "BS Khóa")));
    assertEquals(409, assertThrows(Problem.class, () -> service.reset(ADMIN, customDocId, null)).status);

    // Active custom doctor + patient lookup by phone (+84 format) selecting patient2 -> secondary falls back to patient
    when(db.list(contains("JOIN user_account u ON u.id=d.user_id WHERE d.id=?"), eq(customDocId)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    customDocId,
                    "active",
                    true,
                    "accountActive",
                    true,
                    "displayName",
                    "BS Bảo")));
    when(db.list(contains("u.phone_hash=?"), eq(CRYPTO.hash("0901234567"))))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_PATIENT2_ID,
                    "displayName",
                    "Võ Minh Trí",
                    "username",
                    "patient2",
                    "active",
                    true)));
    when(db.list(contains("WHERE p.id=?"), eq(DemoResetService.DEFAULT_PATIENT_ID)))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    DemoResetService.DEFAULT_PATIENT_ID,
                    "displayName",
                    "Lê Thu Hà",
                    "username",
                    "patient",
                    "active",
                    true)));

    var customResult = service.reset(ADMIN, customDocId, "+84 901-234-567");
    assertEquals(customDocId, customResult.doctorId());
    assertEquals("BS Bảo", customResult.doctorName());
    assertEquals(DemoResetService.DEFAULT_PATIENT2_ID, customResult.primaryPatientId());
    assertEquals("Võ Minh Trí (patient2)", customResult.primaryPatientLabel());
    assertEquals(0, customResult.futureSlotsCreated());
    assertEquals(8, customResult.createdAppointments());

    // Email lookup: disabled patient -> 409
    when(db.list(contains("u.email_hash=?"), eq(CRYPTO.hash("locked@example.test"))))
        .thenReturn(
            List.of(
                Map.of(
                    "id",
                    "00000000-0000-0000-0000-000000000099",
                    "displayName",
                    "Locked",
                    "username",
                    "locked",
                    "active",
                    false)));
    assertEquals(
        409,
        assertThrows(Problem.class, () -> service.reset(ADMIN, null, "LOCKED@example.test")).status);

    // UUID lookup: not found -> 404
    String missingUuid = "30000000-0000-0000-0000-000000000099";
    when(db.list(contains("(u.id=? OR p.id=?)"), eq(missingUuid), eq(missingUuid)))
        .thenReturn(List.of());
    assertEquals(
        404, assertThrows(Problem.class, () -> service.reset(ADMIN, null, missingUuid)).status);

    // Username lookup: ambiguous -> 409
    when(db.list(contains("LOWER(u.username)=?"), eq("dup")))
        .thenReturn(
            List.of(
                Map.of("id", "p1", "displayName", "A", "active", true),
                Map.of("id", "p2", "displayName", "B", "active", true)));
    assertEquals(409, assertThrows(Problem.class, () -> service.reset(ADMIN, null, "DUP")).status);
  }

  @Test
  void controllerDelegatesStatusAndResetWithOptionalRequestBody() {
    Access access = mock(Access.class);
    DemoResetService service = mock(DemoResetService.class);
    Jwt jwt = mock(Jwt.class);
    when(access.actor(jwt)).thenReturn(ADMIN);

    DemoResetController controller = new DemoResetController(access, service);
    controller.status(jwt);
    controller.reset(jwt, null);
    UUID docUuid = UUID.fromString(DemoResetService.DEFAULT_DOCTOR_ID);
    controller.reset(jwt, new DemoResetController.ResetRequest(docUuid, "patient@example.test"));

    verify(service).status(ADMIN);
    verify(service).reset(ADMIN, null, null);
    verify(service).reset(ADMIN, DemoResetService.DEFAULT_DOCTOR_ID, "patient@example.test");
  }

  @Test
  void avoidsOverlappingAppointmentsNearMidnightAndShiftsVideoSlotBackwardOnModeConflict() {
    Db db = mock(Db.class);
    Audit audit = mock(Audit.class);
    ClinicHours hours = mock(ClinicHours.class);
    when(hours.read()).thenReturn(standardWeek());
    when(hours.holidays()).thenReturn(List.of());
    stubDefaultActorLookups(db);

    // Existing IN_PERSON slot at 2026-12-01T16:44:00Z..16:59:00Z (23:44-23:59 VN) causes REMOTE collision
    Instant collidingStart = Instant.parse("2026-12-01T16:44:00Z");
    Instant collidingEnd = Instant.parse("2026-12-01T16:59:00Z");
    when(db.list(
            startsWith("SELECT id, mode FROM slot"),
            eq(DemoResetService.DEFAULT_DOCTOR_ID),
            eq(collidingStart),
            eq(collidingEnd)))
        .thenReturn(List.of(Map.of("id", "colliding-in-person-slot", "mode", "IN_PERSON")));

    // 23:45:10 VN (Tuesday) — less than 15 minutes before midnight
    Clock lateNightClock =
        Clock.fixed(Instant.parse("2026-12-01T16:45:10Z"), ZoneOffset.UTC);
    DemoResetService service =
        new DemoResetService(db, CRYPTO, audit, hours, lateNightClock, ISSUER);

    var result = service.reset(ADMIN, null, null);
    assertEquals(8, result.createdAppointments());
    // Must shift backward to 16:43:00Z + 15m = 16:58:00Z, never forward into the future
    assertEquals("2026-12-01T16:58:00Z", result.videoCallWindowEndsAt());

    // Zero time overlap between any pair of appointments for the same doctor
    var appts = result.appointments();
    for (int i = 0; i < appts.size(); i++) {
      var first = appts.get(i);
      Instant s1 = Instant.parse(first.startAt());
      Instant e1 = Instant.parse(first.endAt());
      for (int j = i + 1; j < appts.size(); j++) {
        var second = appts.get(j);
        Instant s2 = Instant.parse(second.startAt());
        Instant e2 = Instant.parse(second.endAt());
        assertFalse(
            s1.isBefore(e2) && s2.isBefore(e1),
            () -> "Overlap between " + first.scenario() + " and " + second.scenario());
      }
    }
    assertAllSqlPlaceholdersMatch(db);
  }

  private static void assertAllSqlPlaceholdersMatch(Db db) {
    for (var inv : mockingDetails(db).getInvocations()) {
      String method = inv.getMethod().getName();
      if (!Set.of("update", "list", "one", "count").contains(method)) continue;
      Object[] allArgs = inv.getArguments();
      String sql = (String) allArgs[0];
      int argCount = allArgs.length - 1;
      long placeholders = sql.chars().filter(c -> c == '?').count();
      assertEquals(
          placeholders,
          argCount,
          () -> "SQL placeholder mismatch in `" + sql + "` (expected " + placeholders + ", got " + argCount + ")");
      var insertMatcher =
          java.util.regex.Pattern.compile(
                  "INSERT\\s+(?:IGNORE\\s+)?INTO\\s+\\w+\\s*\\(([^)]+)\\)\\s*VALUES\\s*\\(([^)]+)\\)",
                  java.util.regex.Pattern.CASE_INSENSITIVE)
              .matcher(sql);
      if (insertMatcher.find()) {
        int colCount = insertMatcher.group(1).split(",").length;
        int valCount = insertMatcher.group(2).split(",").length;
        assertEquals(
            colCount,
            valCount,
            () -> "INSERT column/value count mismatch in `" + sql + "`");
      }
    }
  }
}
