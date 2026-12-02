package com.clinic.config;

import static org.junit.jupiter.api.Assertions.*;

import com.clinic.auth.Access;
import com.clinic.telehealth.TelehealthService;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

@SpringBootTest
@ActiveProfiles("demo")
@Testcontainers
class DemoResetIntegrationTest {
  @Container
  static MySQLContainer<?> mysql =
      new MySQLContainer<>("mysql:8.4")
          .withUrlParam("sslMode", "DISABLED")
          .withUrlParam("allowPublicKeyRetrieval", "true")
          .withUrlParam("connectionTimeZone", "UTC")
          .withUrlParam("forceConnectionTimeZoneToSession", "true");

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry p) {
    p.add("spring.datasource.url", mysql::getJdbcUrl);
    p.add("spring.datasource.username", mysql::getUsername);
    p.add("spring.datasource.password", mysql::getPassword);
    p.add("spring.flyway.user", () -> "root");
    p.add("spring.flyway.password", mysql::getPassword);
    p.add("clinic.encryption-key", () -> Base64.getEncoder().encodeToString(new byte[32]));
    p.add("clinic.notifications-enabled", () -> false);
    p.add("clinic.mail-from", () -> "reminders@cliniccare.example.test");
    p.add("management.health.mail.enabled", () -> false);
  }

  @Autowired DemoResetService demoReset;
  @Autowired TelehealthService telehealth;
  @MockitoBean JavaMailSender mail;

  @Test
  void resetsDemoDataRepeatedlyOnRealMysqlAndOpensImmediateVideoCall() {
    var admin = new Access.Actor(DemoResetService.DEFAULT_ADMIN_ID, Set.of("ADMINISTRATOR"));
    var doctor = new Access.Actor(DemoResetService.DEFAULT_DOCTOR_USER_ID, Set.of("DOCTOR"));
    var patient = new Access.Actor(DemoResetService.DEFAULT_PATIENT_ID, Set.of("PATIENT"));

    var status = demoReset.status(admin);
    assertTrue(status.enabled());
    assertFalse(status.doctors().isEmpty());
    assertEquals(DemoResetService.DEFAULT_DOCTOR_ID, status.doctors().getFirst().id());
    assertEquals("doctor", status.doctors().getFirst().username());
    assertEquals("doctor@example.test", status.doctors().getFirst().email());
    assertTrue(status.doctors().getFirst().demoAccount());
    assertTrue(status.patients().size() >= 2);
    assertEquals(DemoResetService.DEFAULT_PATIENT_ID, status.patients().getFirst().id());

    // First reset inserts FINAL medical record + ISSUED prescription + WAITING video session
    var first = demoReset.reset(admin, null, null);
    assertEquals(8, first.createdAppointments());
    assertEquals(
        Set.of("CONFIRMED", "CHECKED_IN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"),
        first.appointments().stream()
            .map(DemoResetService.DemoAppointmentSummary::status)
            .collect(java.util.stream.Collectors.toSet()));

    // Patient joins and Doctor immediately starts the video call against real MySQL
    var joinTok = telehealth.join(patient, first.videoCallSessionId(), true);
    assertNotNull(joinTok.get("token"));
    var started = telehealth.start(doctor, first.videoCallSessionId(), 1);
    assertEquals("ACTIVE", started.get("status"));

    // Second reset cleanly ends active session, retains immutable FINAL records/audit, and reseeds for patient2
    var second = demoReset.reset(admin, null, DemoResetService.DEFAULT_PATIENT2_ID);
    assertEquals(8, second.createdAppointments());
    assertEquals(DemoResetService.DEFAULT_PATIENT2_ID, second.primaryPatientId());
    assertNotEquals(first.videoCallSessionId(), second.videoCallSessionId());
  }
}
