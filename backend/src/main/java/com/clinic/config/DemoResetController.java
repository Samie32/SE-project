package com.clinic.config;

import com.clinic.auth.Access;
import io.swagger.v3.oas.annotations.Hidden;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;
import java.util.UUID;
import org.springframework.context.annotation.Profile;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/admin/demo")
@Profile("demo")
@Hidden
public class DemoResetController {
  private final Access access;
  private final DemoResetService service;

  public DemoResetController(Access access, DemoResetService service) {
    this.access = access;
    this.service = service;
  }

  public record ResetRequest(UUID doctorId, @Size(max = 254) String patientQuery) {}

  @GetMapping("/status")
  public DemoResetService.DemoStatus status(@AuthenticationPrincipal Jwt j) {
    return service.status(access.actor(j));
  }

  @PostMapping("/reset")
  public DemoResetService.DemoResetResult reset(
      @AuthenticationPrincipal Jwt j, @Valid @RequestBody(required = false) ResetRequest body) {
    String doctorId = body == null || body.doctorId() == null ? null : body.doctorId().toString();
    String patientQuery = body == null ? null : body.patientQuery();
    return service.reset(access.actor(j), doctorId, patientQuery);
  }
}
