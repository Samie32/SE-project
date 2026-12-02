import { api } from "@/core/client";
import type { AppointmentMode, AppointmentStatus, SessionStatus } from "@/core/types";

export interface DemoDoctorOption {
  id: string;
  userId: string;
  displayName: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  specialties: string[];
  active: boolean;
  accountActive: boolean;
  demoAccount: boolean;
}

export interface DemoPatientOption {
  id: string;
  displayName: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  active: boolean;
  demoAccount: boolean;
}

export interface DemoStatus {
  enabled: boolean;
  defaultDoctorId: string;
  defaultPatientId: string;
  defaultPatientEmail: string;
  defaultSecondaryPatientEmail: string;
  doctors: DemoDoctorOption[];
  patients: DemoPatientOption[];
}

export interface DemoAppointmentSummary {
  id: string;
  mode: AppointmentMode;
  status: AppointmentStatus;
  startAt: string;
  endAt: string;
  doctorId: string;
  patientId: string;
  patientLabel: string;
  scenario: string;
  telehealthSessionId: string | null;
  telehealthStatus: SessionStatus | null;
  queuePosition: number | null;
}

export interface DemoResetInput {
  doctorId?: string;
  patientQuery?: string;
}

export interface DemoResetResult {
  resetAt: string;
  doctorId: string;
  doctorName: string;
  primaryPatientId: string;
  primaryPatientLabel: string;
  videoCallAppointmentId: string;
  videoCallSessionId: string;
  videoCallWindowEndsAt: string;
  createdAppointments: number;
  futureSlotsCreated: number;
  appointments: DemoAppointmentSummary[];
}

export const getDemoStatus = () => api.get<DemoStatus>("/admin/demo/status");
export const resetDemoData = (body: DemoResetInput = {}) =>
  api.post<DemoResetResult>("/admin/demo/reset", body);
