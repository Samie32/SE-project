import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { endSession, getSession } from "@/api/operations";
import { ApiError, errorMessage } from "@/core/client";
import { createCallTransport } from "@/core/rtc-transport";
import { useSession } from "@/core/session";
import type { Appointment, JoinToken, TelehealthSession } from "@/core/types";
import { useCommand } from "@/core/useCommand";
import { WebRtcCall, type CallState } from "@/core/webrtc";
import { useOptionalToast } from "@/ui";

export interface ActiveCallMeta {
  role: "DOCTOR" | "PATIENT";
  appointment: Appointment;
  counterpartName: string;
  roomPath: string;
  consultationPath?: string;
}

export interface ActiveCallRecord {
  meta: ActiveCallMeta;
  session: TelehealthSession;
  token: JoinToken;
  callState: CallState;
  callError: string;
  deviceNote: string;
  error: string;
  busy: boolean;
  cam: boolean;
  mic: boolean;
  media: "idle" | "busy" | "ok" | "denied";
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  playRequired: boolean;
  compatDisplay: boolean;
  joinedAt: number;
  videoDeviceId: string;
  audioDeviceId: string;
  facingMode: "user" | "environment";
  streamRev: number;
}

export interface ActivateCallInput {
  meta: ActiveCallMeta;
  session: TelehealthSession;
  token: JoinToken;
  localStream: MediaStream;
  cam: boolean;
  mic: boolean;
  deviceNote?: string;
  facingMode?: "user" | "environment";
  onSessionChange?: (s: TelehealthSession | null) => void;
}

export interface ActiveCallContextValue {
  activeCall: ActiveCallRecord | null;
  hasLiveCall: boolean;
  isRoomVisible: boolean;
  setRoomVisible: (appointmentId: string, visible: boolean) => void;
  syncRoomCallbacks: (
    appointmentId: string,
    metaPatch: Partial<ActiveCallMeta>,
    onSessionChange?: (s: TelehealthSession | null) => void,
  ) => void;
  activateCall: (input: ActivateCallInput) => void;
  goToActiveRoom: () => void;
  toggleCam: () => Promise<void>;
  toggleMic: () => void;
  switchVideoDevice: (deviceId?: string) => Promise<void>;
  switchAudioDevice: (deviceId: string) => Promise<void>;
  restart: () => Promise<void>;
  leave: () => void;
  end: () => Promise<TelehealthSession | null>;
  getStats: () => Promise<RTCStatsReport | undefined>;
  enableAudio: () => void;
  setCompatDisplay: (next: boolean | ((prev: boolean) => boolean)) => void;
}

const Ctx = createContext<ActiveCallContextValue | null>(null);

export function useOptionalActiveCall(): ActiveCallContextValue | null {
  return useContext(Ctx);
}

const LIVE_STATUSES = new Set<TelehealthSession["status"]>(["WAITING", "ACTIVE", "RECONNECTING"]);
const TERMINAL_STATUSES = new Set<TelehealthSession["status"]>(["ENDED", "CANCELLED"]);

function sameAppointment(a: Appointment, b: Appointment): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.version === b.version &&
    a.encounterId === b.encounterId &&
    a.startAt === b.startAt &&
    a.endAt === b.endAt
  );
}

/**
 * Giữ vòng đời WebRTC + MediaStream ở cấp AppShell để bác sĩ và bệnh nhân
 * có thể di chuyển sang bất kỳ trang nào (bệnh án, lịch hẹn, tài khoản...) mà không rớt cuộc gọi.
 */
export function ActiveCallProvider({ children }: { children: ReactNode }) {
  const { identity } = useSession();
  const navigate = useNavigate();
  const command = useCommand();
  const toast = useOptionalToast();

  const [activeCall, setActiveCall] = useState<ActiveCallRecord | null>(null);
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});

  const mountedRef = useRef(true);
  const activeRef = useRef<ActiveCallRecord | null>(null);
  const sessionRef = useRef<TelehealthSession | null>(null);
  const callRef = useRef<WebRtcCall | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const onSessionChangeRef = useRef<((s: TelehealthSession | null) => void) | undefined>(undefined);
  const ownerUserIdRef = useRef<string | null>(null);
  const pollingRef = useRef(false);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);

  activeRef.current = activeCall;
  const hasLiveCall = Boolean(activeCall && LIVE_STATUSES.has(activeCall.session.status));
  const isRoomVisible = Boolean(activeCall && (visibleCounts[activeCall.meta.appointment.id] ?? 0) > 0);
  const isRoomVisibleRef = useRef(isRoomVisible);
  isRoomVisibleRef.current = isRoomVisible;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== undefined) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    pollingRef.current = false;
  }, []);

  const teardownMediaAndPeer = useCallback(() => {
    stopPolling();
    callRef.current?.close();
    callRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    sessionRef.current = null;
    onSessionChangeRef.current = undefined;
    ownerUserIdRef.current = null;
  }, [stopPolling]);

  const applySessionUpdate = useCallback(
    (next: TelehealthSession) => {
      if (!mountedRef.current) return;
      const curActive = activeRef.current;
      const curSession = sessionRef.current;
      if (!curActive || !curSession || next.id !== curSession.id) return;
      if (
        next.version < curSession.version ||
        (TERMINAL_STATUSES.has(curSession.status) && next.status !== curSession.status)
      ) {
        return;
      }

      if (TERMINAL_STATUSES.has(next.status)) {
        const cb = onSessionChangeRef.current;
        const wasHidden = !isRoomVisibleRef.current;
        teardownMediaAndPeer();
        setActiveCall(null);
        cb?.(next);
        if (wasHidden) {
          toast?.success(
            next.status === "CANCELLED" ? "Phiên khám từ xa đã hủy." : "Phiên khám từ xa đã kết thúc.",
          );
        }
        return;
      }

      const changed = curSession.status !== next.status || curSession.version !== next.version;
      sessionRef.current = next;
      setActiveCall((prev) => (prev && prev.session.id === next.id ? { ...prev, session: next, error: "" } : prev));
      callRef.current?.updateSession(next);
      if (changed) onSessionChangeRef.current?.(next);
    },
    [teardownMediaAndPeer, toast],
  );

  const refreshActiveSession = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || pollingRef.current || TERMINAL_STATUSES.has(s.status)) return;
    pollingRef.current = true;
    try {
      const latest = await getSession(s.id);
      if (mountedRef.current && sessionRef.current?.id === latest.id) {
        applySessionUpdate(latest);
      }
    } catch {
      // Bỏ qua lỗi polling tạm thời trong nền để tránh nhiễu cuộc gọi đang ổn định.
    } finally {
      pollingRef.current = false;
    }
  }, [applySessionUpdate]);

  const activateCall = useCallback(
    (input: ActivateCallInput) => {
      if (TERMINAL_STATUSES.has(input.session.status)) {
        input.localStream.getTracks().forEach((t) => t.stop());
        input.onSessionChange?.(input.session);
        return;
      }

      const prevStream = streamRef.current;
      stopPolling();
      callRef.current?.close();
      callRef.current = null;
      if (prevStream && prevStream !== input.localStream) {
        prevStream.getTracks().forEach((t) => t.stop());
      }

      ownerUserIdRef.current = identity?.id ?? null;
      streamRef.current = input.localStream;
      sessionRef.current = input.session;
      onSessionChangeRef.current = input.onSessionChange;

      const vDev = input.localStream.getVideoTracks?.()[0]?.getSettings?.().deviceId ?? "";
      const aDev = input.localStream.getAudioTracks?.()[0]?.getSettings?.().deviceId ?? "";
      const record: ActiveCallRecord = {
        meta: input.meta,
        session: input.session,
        token: input.token,
        callState: "idle",
        callError: "",
        deviceNote: input.deviceNote ?? "",
        error: "",
        busy: false,
        cam: input.cam,
        mic: input.mic,
        media: "ok",
        localStream: input.localStream,
        remoteStream: null,
        playRequired: false,
        compatDisplay: false,
        joinedAt: Date.now(),
        videoDeviceId: vDev,
        audioDeviceId: aDev,
        facingMode: input.facingMode ?? "user",
        streamRev: 0,
      };
      activeRef.current = record;
      setActiveCall(record);

      let engineActive = true;
      const sessionId = input.session.id;
      const engine = new WebRtcCall({
        role: input.meta.role,
        session: input.session,
        transport: createCallTransport(sessionId, input.meta.role === "PATIENT"),
        onRemoteStream: (value) => {
          if (!engineActive || !mountedRef.current) return;
          setActiveCall((prev) => (prev && prev.session.id === sessionId ? { ...prev, remoteStream: value } : prev));
        },
        onState: (value) => {
          if (!engineActive || !mountedRef.current) return;
          setActiveCall((prev) => (prev && prev.session.id === sessionId ? { ...prev, callState: value } : prev));
        },
        onError: (value) => {
          if (!engineActive || !mountedRef.current) return;
          setActiveCall((prev) => (prev && prev.session.id === sessionId ? { ...prev, callError: value } : prev));
        },
        onToken: (value) => {
          if (!engineActive || !mountedRef.current) return;
          setActiveCall((prev) => (prev && prev.session.id === sessionId ? { ...prev, token: value } : prev));
        },
        onSession: (value) => {
          if (!engineActive || !mountedRef.current) return;
          applySessionUpdate(value);
        },
      });
      const origClose = engine.close.bind(engine);
      engine.close = () => {
        engineActive = false;
        origClose();
      };
      callRef.current = engine;
      engine.updateSession(input.session);
      void engine.admit(input.token, input.localStream).catch(() => {
        if (engineActive && mountedRef.current) {
          setActiveCall((prev) =>
            prev && prev.session.id === sessionId
              ? { ...prev, callError: "Không khởi tạo được cuộc gọi. Kiểm tra cấu hình kết nối và thử lại." }
              : prev,
          );
        }
      });

      pollTimerRef.current = setInterval(() => {
        if (sessionRef.current && !TERMINAL_STATUSES.has(sessionRef.current.status)) {
          void refreshActiveSession();
        }
      }, 5000);
    },
    [applySessionUpdate, identity?.id, refreshActiveSession, stopPolling],
  );

  const setRoomVisible = useCallback((appointmentId: string, visible: boolean) => {
    setVisibleCounts((prev) => {
      const cur = prev[appointmentId] ?? 0;
      const next = Math.max(0, cur + (visible ? 1 : -1));
      if (next === cur) return prev;
      const copy = { ...prev };
      if (next === 0) delete copy[appointmentId];
      else copy[appointmentId] = next;
      return copy;
    });
  }, []);

  const syncRoomCallbacks = useCallback(
    (
      appointmentId: string,
      metaPatch: Partial<ActiveCallMeta>,
      onSessionChange?: (s: TelehealthSession | null) => void,
    ) => {
      if (activeRef.current?.meta.appointment.id !== appointmentId) return;
      onSessionChangeRef.current = onSessionChange;
      setActiveCall((prev) => {
        if (!prev || prev.meta.appointment.id !== appointmentId) return prev;
        const nextAppt = metaPatch.appointment ?? prev.meta.appointment;
        const nextName = metaPatch.counterpartName ?? prev.meta.counterpartName;
        const nextRoomPath = metaPatch.roomPath ?? prev.meta.roomPath;
        const nextConsultPath =
          "consultationPath" in metaPatch ? metaPatch.consultationPath : prev.meta.consultationPath;
        if (
          sameAppointment(prev.meta.appointment, nextAppt) &&
          prev.meta.counterpartName === nextName &&
          prev.meta.roomPath === nextRoomPath &&
          prev.meta.consultationPath === nextConsultPath
        ) {
          return prev;
        }
        return {
          ...prev,
          meta: {
            ...prev.meta,
            appointment: nextAppt,
            counterpartName: nextName,
            roomPath: nextRoomPath,
            consultationPath: nextConsultPath,
          },
        };
      });
    },
    [],
  );

  const toggleMic = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const nextMic = !cur.mic;
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = nextMic;
    });
    setActiveCall((prev) => (prev ? { ...prev, mic: nextMic } : prev));
  }, []);

  const toggleCam = useCallback(async () => {
    const cur = activeRef.current;
    if (!cur) return;
    if (!streamRef.current) {
      setActiveCall((prev) => (prev ? { ...prev, cam: !prev.cam } : prev));
      return;
    }
    const tracks = streamRef.current.getVideoTracks();
    if (tracks.length > 0) {
      const nextCam = !cur.cam;
      tracks.forEach((t) => {
        t.enabled = nextCam;
      });
      setActiveCall((prev) => (prev ? { ...prev, cam: nextCam } : prev));
      return;
    }
    try {
      const camera = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      const st = sessionRef.current?.status;
      if (!mountedRef.current || !activeRef.current || (st && TERMINAL_STATUSES.has(st))) {
        camera.getTracks().forEach((t) => t.stop());
        return;
      }
      const addedTracks = camera.getVideoTracks();
      addedTracks.forEach((t) => streamRef.current!.addTrack(t));
      await callRef.current?.replaceLocalStream(streamRef.current);
      const settings = addedTracks[0]?.getSettings?.();
      const resolvedDeviceId = settings?.deviceId ?? "";
      const resolvedFacing: "user" | "environment" = settings?.facingMode === "environment" ? "environment" : "user";
      setActiveCall((prev) =>
        prev
          ? {
              ...prev,
              cam: true,
              callError: "",
              deviceNote: "",
              videoDeviceId: resolvedDeviceId || prev.videoDeviceId,
              facingMode: resolvedFacing,
              streamRev: prev.streamRev + 1,
            }
          : prev,
      );
    } catch {
      setActiveCall((prev) =>
        prev ? { ...prev, callError: "Không mở được camera. Bạn vẫn có thể tiếp tục bằng âm thanh." } : prev,
      );
    }
  }, []);

  const switchVideoDevice = useCallback(async (deviceId?: string) => {
    const cur = activeRef.current;
    if (!cur || !navigator.mediaDevices?.getUserMedia) return;
    const nextFacing = cur.facingMode === "user" ? "environment" : "user";
    try {
      let nextCam: MediaStream;
      let resolvedDeviceId = deviceId || "";
      let resolvedFacing: "user" | "environment" = cur.facingMode;
      if (deviceId) {
        nextCam = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: deviceId } },
          audio: false,
        });
      } else {
        try {
          nextCam = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { exact: nextFacing } },
            audio: false,
          });
          resolvedFacing = nextFacing;
        } catch {
          const all = (await navigator.mediaDevices.enumerateDevices?.().catch(() => [])) ?? [];
          const cams = all.filter((d) => d.kind === "videoinput" && d.deviceId);
          if (cams.length <= 1) {
            setActiveCall((prev) =>
              prev ? { ...prev, deviceNote: "Thiết bị hiện chỉ có 1 camera." } : prev,
            );
            return;
          }
          const idx = cams.findIndex((c) => c.deviceId === cur.videoDeviceId);
          const next = cams[(idx + 1) % cams.length];
          nextCam = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: next.deviceId } },
            audio: false,
          });
          resolvedDeviceId = next.deviceId;
        }
      }
      const st = sessionRef.current?.status;
      if (!mountedRef.current || !activeRef.current || (st && TERMINAL_STATUSES.has(st))) {
        nextCam.getTracks().forEach((t) => t.stop());
        return;
      }
      if (!streamRef.current) {
        nextCam.getTracks().forEach((t) => t.stop());
        return;
      }
      const oldVideo = streamRef.current.getVideoTracks();
      for (const t of oldVideo) {
        streamRef.current.removeTrack(t);
        t.stop();
      }
      const added = nextCam.getVideoTracks();
      for (const t of added) {
        t.enabled = true;
        streamRef.current.addTrack(t);
      }
      await callRef.current?.replaceLocalStream(streamRef.current);
      const settings = added[0]?.getSettings?.();
      resolvedDeviceId = resolvedDeviceId || settings?.deviceId || cur.videoDeviceId;
      if (settings?.facingMode === "environment" || settings?.facingMode === "user") {
        resolvedFacing = settings.facingMode;
      }
      setActiveCall((prev) =>
        prev
          ? {
              ...prev,
              cam: true,
              callError: "",
              deviceNote: "",
              videoDeviceId: resolvedDeviceId,
              facingMode: resolvedFacing,
              streamRev: prev.streamRev + 1,
            }
          : prev,
      );
    } catch {
      setActiveCall((prev) =>
        prev
          ? {
              ...prev,
              callError: deviceId
                ? "Không đổi được camera. Kiểm tra thiết bị và thử lại."
                : prev.callError,
              deviceNote: deviceId ? prev.deviceNote : "Thiết bị hiện chỉ có 1 camera.",
            }
          : prev,
      );
    }
  }, []);

  const switchAudioDevice = useCallback(async (deviceId: string) => {
    const cur = activeRef.current;
    if (!cur || !deviceId || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const nextMic = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
        video: false,
      });
      const st = sessionRef.current?.status;
      if (!mountedRef.current || !activeRef.current || (st && TERMINAL_STATUSES.has(st))) {
        nextMic.getTracks().forEach((t) => t.stop());
        return;
      }
      if (!streamRef.current) {
        nextMic.getTracks().forEach((t) => t.stop());
        return;
      }
      const oldAudio = streamRef.current.getAudioTracks();
      for (const t of oldAudio) {
        streamRef.current.removeTrack(t);
        t.stop();
      }
      const added = nextMic.getAudioTracks();
      for (const t of added) {
        t.enabled = cur.mic;
        streamRef.current.addTrack(t);
      }
      await callRef.current?.replaceLocalStream(streamRef.current);
      setActiveCall((prev) =>
        prev
          ? {
              ...prev,
              audioDeviceId: deviceId,
              callError: "",
              streamRev: prev.streamRev + 1,
            }
          : prev,
      );
    } catch {
      setActiveCall((prev) =>
        prev ? { ...prev, callError: "Không đổi được micro. Kiểm tra thiết bị và thử lại." } : prev,
      );
    }
  }, []);

  const restart = useCallback(async () => {
    if (!callRef.current || !activeRef.current) return;
    setActiveCall((prev) => (prev ? { ...prev, busy: true, error: "" } : prev));
    try {
      await callRef.current.restart();
    } catch (e) {
      if (mountedRef.current) {
        setActiveCall((prev) => (prev ? { ...prev, error: errorMessage(e) } : prev));
      }
    } finally {
      if (mountedRef.current) {
        setActiveCall((prev) => (prev ? { ...prev, busy: false } : prev));
      }
    }
  }, []);

  const leave = useCallback(() => {
    const lastSession = sessionRef.current;
    const cb = onSessionChangeRef.current;
    teardownMediaAndPeer();
    setActiveCall(null);
    cb?.(lastSession);
  }, [teardownMediaAndPeer]);

  const end = useCallback(async (): Promise<TelehealthSession | null> => {
    const cur = activeRef.current;
    if (!cur) return null;
    setActiveCall((prev) => (prev ? { ...prev, busy: true, error: "" } : prev));
    try {
      const ended = await command(
        `end:${cur.session.id}`,
        { version: cur.session.version },
        (key) => endSession(cur.session.id, cur.session.version, key),
      );
      const cb = onSessionChangeRef.current;
      teardownMediaAndPeer();
      setActiveCall(null);
      cb?.(ended);
      toast?.success("Đã kết thúc phiên. Hãy hoàn tất hồ sơ bệnh án và lần khám.");
      return ended;
    } catch (e) {
      if (mountedRef.current) {
        setActiveCall((prev) => (prev ? { ...prev, busy: false, error: errorMessage(e) } : prev));
      }
      if (e instanceof ApiError && e.status === 409) {
        void refreshActiveSession();
      }
      return null;
    }
  }, [command, refreshActiveSession, teardownMediaAndPeer, toast]);

  const getStats = useCallback(async () => {
    return callRef.current?.getStats();
  }, []);

  const enableAudio = useCallback(() => {
    const el = remoteAudioRef.current;
    if (!el) return;
    void el
      .play()
      .then(() => {
        if (mountedRef.current) {
          setActiveCall((prev) => (prev ? { ...prev, playRequired: false } : prev));
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setActiveCall((prev) => (prev ? { ...prev, callError: "Hãy cho phép trình duyệt phát âm thanh." } : prev));
        }
      });
  }, []);

  const setCompatDisplay = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setActiveCall((prev) => {
      if (!prev) return prev;
      const val = typeof next === "function" ? next(prev.compatDisplay) : next;
      return { ...prev, compatDisplay: val };
    });
  }, []);

  const goToActiveRoom = useCallback(() => {
    const roomPath = activeRef.current?.meta.roomPath;
    if (roomPath) navigate(roomPath);
  }, [navigate]);

  // Phát âm thanh người tham gia liên tục trên thẻ <audio> cấp shell để chuyển trang không bị ngắt tiếng.
  useEffect(() => {
    const audio = remoteAudioRef.current;
    if (!audio) return;
    const remote = activeCall?.remoteStream ?? null;
    if (audio.srcObject !== remote) {
      audio.srcObject = remote;
    }
    if (remote) {
      setActiveCall((prev) => (prev && prev.playRequired ? { ...prev, playRequired: false } : prev));
      void audio.play().catch(() => {
        if (mountedRef.current && audio.srcObject === remote) {
          setActiveCall((prev) => (prev ? { ...prev, playRequired: true } : prev));
        }
      });
    }
  }, [activeCall?.remoteStream]);

  // Tự khôi phục WebRTC khi rớt mạng tạm thời.
  useEffect(() => {
    if (!hasLiveCall) return;
    const onOnline = () => {
      if (callRef.current && ["ACTIVE", "RECONNECTING"].includes(sessionRef.current?.status ?? "")) {
        void callRef.current.restart();
      }
    };
    const onOffline = () => {
      setActiveCall((prev) =>
        prev
          ? {
              ...prev,
              callError: "Thiết bị đang mất mạng. Cuộc gọi sẽ thử nối lại khi có mạng.",
              callState: "reconnecting",
            }
          : prev,
      );
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [hasLiveCall]);

  // Lớp chống bấm nhầm #4: cảnh báo trình duyệt khi reload/đóng tab giữa cuộc gọi đang nối.
  useEffect(() => {
    if (!hasLiveCall) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [hasLiveCall]);

  // Nếu đổi sang tài khoản khác thì tự dọn sạch cuộc gọi cũ.
  useEffect(() => {
    const curId = identity?.id ?? null;
    if (activeRef.current && ownerUserIdRef.current !== null && curId !== ownerUserIdRef.current) {
      teardownMediaAndPeer();
      setActiveCall(null);
    }
  }, [identity?.id, teardownMediaAndPeer]);

  // Dọn tài nguyên khi AppShell unmount (đăng xuất / thoát app).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardownMediaAndPeer();
    };
  }, [teardownMediaAndPeer]);

  const value = useMemo<ActiveCallContextValue>(
    () => ({
      activeCall,
      hasLiveCall,
      isRoomVisible,
      setRoomVisible,
      syncRoomCallbacks,
      activateCall,
      goToActiveRoom,
      toggleCam,
      toggleMic,
      switchVideoDevice,
      switchAudioDevice,
      restart,
      leave,
      end,
      getStats,
      enableAudio,
      setCompatDisplay,
    }),
    [
      activeCall,
      hasLiveCall,
      isRoomVisible,
      setRoomVisible,
      syncRoomCallbacks,
      activateCall,
      goToActiveRoom,
      toggleCam,
      toggleMic,
      switchVideoDevice,
      switchAudioDevice,
      restart,
      leave,
      end,
      getStats,
      enableAudio,
      setCompatDisplay,
    ],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      <audio ref={remoteAudioRef} autoPlay playsInline hidden aria-hidden="true" />
    </Ctx.Provider>
  );
}
