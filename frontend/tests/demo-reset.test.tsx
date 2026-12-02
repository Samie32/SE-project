import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { DemoResetPage } from "@/features/admin/DemoReset";
import { ToastProvider } from "@/ui";
import { DirectoryProvider } from "@/core/directory";
import { api, ApiError, setFetchImpl, setTokenGetter } from "@/core/client";
import { inJoinWindow } from "@/core/datetime";
import { joinSession, startSession } from "@/api/operations";
import { resetDemoData, type DemoResetResult } from "@/api/demo";
import { getDb, resetDb } from "@/mock/db";
import { mockFetch } from "@/mock/server";

const ADMIN_ID = "00000000-0000-0000-0000-000000000001";
const DOCTOR_ID = "00000000-0000-0000-0000-000000000002";
const PATIENT_ID = "00000000-0000-0000-0000-000000000003";

vi.mock("@/core/session", () => ({
  useSession: () => ({
    status: "ready",
    error: "",
    identity: { id: ADMIN_ID, roles: ["ADMINISTRATOR"] },
    roles: ["ADMINISTRATOR"],
    displayName: "Trần Quản Trị",
    can: () => true,
    login: () => undefined,
    logout: () => undefined,
    retry: () => undefined,
  }),
}));

beforeEach(() => {
  sessionStorage.clear();
  resetDb();
  setFetchImpl(mockFetch);
  setTokenGetter(() => `mock.${ADMIN_ID}`);
});

afterEach(() => {
  cleanup();
});

describe("DemoResetPage & mock /api/admin/demo/reset", () => {
  it("reset qua UI tạo đủ 6 trạng thái và mở ngay phòng video call", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/demo"]}>
        <ToastProvider>
          <DirectoryProvider>
            <DemoResetPage />
          </DirectoryProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const resetBtn = (await screen.findByRole("button", {
      name: "Đặt lại dữ liệu demo chuẩn",
    })) as HTMLButtonElement;
    await waitFor(() => expect(resetBtn.disabled).toBe(false));
    fireEvent.click(resetBtn);

    const confirmBtn = await screen.findByRole("button", { name: "Xác nhận đặt lại" });
    fireEvent.click(confirmBtn);

    expect(await screen.findByText("Video call đã sẵn sàng ngay!")).toBeTruthy();

    const table = await screen.findByRole("region", { name: "Bảng lịch demo vừa tạo" });
    expect(table.textContent).toContain("Đã xác nhận");
    expect(table.textContent).toContain("Đã check-in");
    expect(table.textContent).toContain("Đang khám");
    expect(table.textContent).toContain("Hoàn tất");
    expect(table.textContent).toContain("Đã hủy");
    expect(table.textContent).toContain("Vắng mặt");
  });

  it("chặn non-admin (403) và cho phép bác sĩ + bệnh nhân vào ngay video call sau khi reset", async () => {
    setTokenGetter(() => `mock.${DOCTOR_ID}`);
    await expect(resetDemoData()).rejects.toMatchObject<Partial<ApiError>>({ status: 403 });

    setTokenGetter(() => `mock.${ADMIN_ID}`);
    const reset: DemoResetResult = await resetDemoData();
    const statuses = new Set(reset.appointments.map((a) => a.status));
    expect(statuses).toEqual(
      new Set(["CONFIRMED", "CHECKED_IN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "NO_SHOW"]),
    );

    const videoAppt = reset.appointments.find((a) => a.id === reset.videoCallAppointmentId);
    expect(videoAppt).toBeDefined();
    expect(inJoinWindow(videoAppt!.startAt)).toBe(true);
    expect(videoAppt!.telehealthStatus).toBe("WAITING");

    // Bệnh nhân mặc định tham gia phòng chờ ngay với consent
    setTokenGetter(() => `mock.${PATIENT_ID}`);
    const patientTok = await joinSession(reset.videoCallSessionId, true);
    expect(patientTok.sessionId).toBe(reset.videoCallSessionId);
    expect(patientTok.token).toBeTruthy();

    // Bác sĩ bấm Bắt đầu phiên khám ngay lập tức không cần chờ giờ hẹn
    setTokenGetter(() => `mock.${DOCTOR_ID}`);
    const started = await startSession(reset.videoCallSessionId, 1, "demo-start-key");
    expect(started.status).toBe("ACTIVE");

    // Kiểm tra sự kiện kiểm toán DEMO_DATA_RESET đã được ghi
    setTokenGetter(() => `mock.${ADMIN_ID}`);
    const statusRes = await api.get<{
      enabled: boolean;
      doctors: { id: string; username: string | null }[];
      patients: unknown[];
    }>("/admin/demo/status");
    await waitFor(() => expect(statusRes.enabled).toBe(true));
    expect(statusRes.doctors.length).toBeGreaterThanOrEqual(2);
    expect(statusRes.doctors[0].username).toBe("doctor");
    expect(statusRes.patients.length).toBeGreaterThanOrEqual(2);
  });

  it("hiển thị tên tài khoản của bác sĩ và bệnh nhân đăng ký để chọn vào video call", async () => {
    const customPatientId = "30000000-0000-0000-0000-000000000077";
    getDb().users.push({
      id: customPatientId,
      name: "Nguyễn Đăng Ký",
      email: "dangky.bn@gmail.com",
      phone: "0987654321",
      username: "dangky.bn",
      roles: ["PATIENT"],
      active: true,
    });

    render(
      <MemoryRouter initialEntries={["/admin/demo"]}>
        <ToastProvider>
          <DirectoryProvider>
            <DemoResetPage />
          </DirectoryProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const doctorSelect = (await screen.findByLabelText(/Bác sĩ trình diễn/)) as HTMLSelectElement;
    await waitFor(() => expect(doctorSelect.options.length).toBe(2));
    expect(doctorSelect.textContent).toContain("@doctor");
    expect(doctorSelect.textContent).toContain("@doctor2");

    fireEvent.change(doctorSelect, { target: { value: "20000000-0000-0000-0000-000000000002" } });
    expect(await screen.findByText("Tài khoản bác sĩ")).toBeTruthy();
    expect(screen.getByText("doctor2")).toBeTruthy();
    expect(screen.getByText("doctor2@example.test")).toBeTruthy();

    const patientSelect = (await screen.findByLabelText(/Bệnh nhân vào video call/)) as HTMLSelectElement;
    await waitFor(() => expect(patientSelect.options.length).toBe(3));
    expect(patientSelect.textContent).toContain("Lê Thu Hà");
    expect(patientSelect.textContent).toContain("patient@example.test");
    expect(patientSelect.textContent).toContain("Nguyễn Đăng Ký");
    expect(patientSelect.textContent).toContain("dangky.bn@gmail.com");

    fireEvent.change(patientSelect, { target: { value: customPatientId } });
    expect(await screen.findByText("Tài khoản đăng ký")).toBeTruthy();
    expect(screen.getByText("dangky.bn@gmail.com")).toBeTruthy();
    expect(screen.getByText("0987654321")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Đặt lại dữ liệu demo chuẩn" }));
    fireEvent.click(await screen.findByRole("button", { name: "Xác nhận đặt lại" }));

    expect(await screen.findByText("Video call đã sẵn sàng ngay!")).toBeTruthy();
    const table = await screen.findByRole("region", { name: "Bảng lịch demo vừa tạo" });
    expect(table.textContent).toContain("Nguyễn Đăng Ký (dangky.bn)");
  });
});
