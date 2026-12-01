import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  Calendar,
  Camera,
  CameraOff,
  ChevronDown,
  ChevronUp,
  Clock,
  Columns2,
  FlipHorizontal2,
  LogIn,
  Maximize2,
  Mic,
  MicOff,
  PhoneOff,
  PlayCircle,
  RefreshCw,
  Settings2,
  SwitchCamera,
  UserRound,
  Video,
  Volume2,
} from "lucide-react";
import { endSession, getAppointmentSession, getSession, joinSession, prepareSession, startSession } from "@/api/operations";
import { WebRtcCall, type CallState } from "@/core/webrtc";
import { createCallTransport } from "@/core/rtc-transport";
import { useCommand } from "@/core/useCommand";
import { config } from "@/core/config";
import { ApiError, errorMessage } from "@/core/client";
import { MIN, formatDate, formatTime, inJoinWindow } from "@/core/datetime";
import { SESSION_STATUS, apptCode } from "@/core/labels";
import { useNow } from "@/core/useAsync";
import type { Appointment, JoinToken, TelehealthSession } from "@/core/types";
import { ConfirmDialog, Notice, PendingBackend, Pill, useToast } from "@/ui";
import { useOptionalActiveCall } from "./ActiveCallContext";
import {
  classifyPing,
  listMediaDevices,
  playSpeakerTestTone,
  supportsFrontRearSwitch,
  useMicLevel,
  type MediaDeviceList,
} from "./telehealthMedia";

interface Props {
  role: "DOCTOR" | "PATIENT";
  appointment: Appointment;
  counterpartName: string;
  onSessionChange?: (s: TelehealthSession | null) => void;
  roomPath?: string;
  consultationPath?: string;
  visible?: boolean;
}

const STATE_LABEL: Record<CallState, string> = {
  idle: "Chưa tham gia",
  connecting: "Đang kết nối cuộc gọi",
  connected: "Đã kết nối",
  reconnecting: "Đang nối lại",
  failed: "Chưa kết nối được",
  closed: "Đã rời cuộc gọi",
};

const MIC_BAR_INDEXES = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

/**
 * Phòng khám từ xa dùng chung. Vòng đời phiên chạy qua API (prepare → join → start → end).
 * Hỗ trợ bố cục Studio (Tiêu điểm / Chia đôi), kiểm tra Micro/Loa thời gian thực,
 * đổi/lật gương camera, chỉ số Ping trực quan và giữ cuộc gọi liên tục khi chuyển trang.
 */
export function TelehealthRoom({
  role,
  appointment,
  counterpartName,
  onSessionChange,
  roomPath,
  consultationPath,
  visible = true,
}: Props) {
  const toast = useToast();
  const command = useCommand();
  const activeCallCtx = useOptionalActiveCall();
  const now = useNow(1000).getTime();
  const enabled = config.backend.telehealth;

  const activeCall = activeCallCtx?.activeCall ?? null;
  const isManagedActive = Boolean(activeCall && activeCall.meta.appointment.id === appointment.id);
  const otherActiveCall = activeCall && activeCall.meta.appointment.id !== appointment.id ? activeCall : null;

  const [session, setSession] = useState<TelehealthSession | null>(null);
  const [callState, setCallState] = useState<CallState>("idle");
  const [callError, setCallError] = useState("");
  const [deviceNote, setDeviceNote] = useState("");
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [playRequired, setPlayRequired] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [videoStats, setVideoStats] = useState("");
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [callGeneration, setCallGeneration] = useState(0);
  const call = useRef<WebRtcCall | null>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);
  const remoteCanvas = useRef<HTMLCanvasElement>(null);
  const [compatDisplay, setCompatDisplay] = useState(false);
  const [token, setToken] = useState<JoinToken | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmSwitchLeave, setConfirmSwitchLeave] = useState(false);
  const [cam, setCam] = useState(true);
  const [mic, setMic] = useState(true);
  const [media, setMedia] = useState<"idle" | "busy" | "ok" | "denied">("idle");
  const [mirror, setMirror] = useState(true);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const [layoutMode, setLayoutMode] = useState<"focus" | "grid">("focus");
  const [devices, setDevices] = useState<MediaDeviceList>({ cameras: [], mics: [] });
  const [selectedVideoId, setSelectedVideoId] = useState("");
  const [selectedAudioId, setSelectedAudioId] = useState("");
  const [localStreamRev, setLocalStreamRev] = useState(0);
  const [testingSpeaker, setTestingSpeaker] = useState(false);
  const [showDeviceSettings, setShowDeviceSettings] = useState(false);

  const camSelectId = useId();
  const micSelectId = useId();
  const stream = useRef<MediaStream | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<TelehealthSession | null>(null);
  const changeRef = useRef(onSessionChange);
  changeRef.current = onSessionChange;
  const mounted = useRef(false);
  const fetching = useRef(false);
  const speakerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const setS = useCallback((s: TelehealthSession | null) => {
    if (!mounted.current) return;
    const current = sessionRef.current;
    if (
      s &&
      current &&
      (s.version < current.version || (["ENDED", "CANCELLED"].includes(current.status) && s.status !== current.status))
    ) {
      return;
    }
    const changed = sessionRef.current?.status !== s?.status || sessionRef.current?.version !== s?.version;
    sessionRef.current = s;
    setSession(s);
    if (changed) changeRef.current?.(s);
  }, []);

  const notifyManagedSessionChange = useCallback((s: TelehealthSession | null) => {
    if (s && ["ENDED", "CANCELLED"].includes(s.status)) {
      if (mounted.current) {
        sessionRef.current = s;
        setSession(s);
      }
    }
    changeRef.current?.(s);
  }, []);

  const effectiveSession = isManagedActive ? activeCall!.session : session;
  const effectiveToken = isManagedActive ? activeCall!.token : token;
  const effectiveCallState = isManagedActive ? activeCall!.callState : callState;
  const effectiveCallError = isManagedActive ? activeCall!.callError : callError;
  const effectiveDeviceNote = isManagedActive ? activeCall!.deviceNote : deviceNote;
  const effectiveError = isManagedActive ? activeCall!.error : error;
  const effectiveBusy = isManagedActive ? activeCall!.busy : busy;
  const effectiveCam = isManagedActive ? activeCall!.cam : cam;
  const effectiveMic = isManagedActive ? activeCall!.mic : mic;
  const effectiveMedia = isManagedActive ? activeCall!.media : media;
  const effectiveLocalStream = isManagedActive ? activeCall!.localStream : localStream;
  const effectiveRemoteStream = isManagedActive ? activeCall!.remoteStream : remoteStream;
  const effectivePlayRequired = isManagedActive ? activeCall!.playRequired : playRequired;
  const effectiveCompatDisplay = isManagedActive ? activeCall!.compatDisplay : compatDisplay;
  const effectiveFacingMode = isManagedActive ? activeCall!.facingMode : facingMode;
  const effectiveStreamRev = isManagedActive ? activeCall!.streamRev : localStreamRev;
  const effectiveVideoId =
    (isManagedActive ? activeCall!.videoDeviceId : selectedVideoId) || devices.cameras[0]?.deviceId || "";
  const effectiveAudioId =
    (isManagedActive ? activeCall!.audioDeviceId : selectedAudioId) || devices.mics[0]?.deviceId || "";
  const effectiveMirror = mirror && effectiveFacingMode !== "environment";

  const st = effectiveSession?.status;
  const sInfo = st ? SESSION_STATUS[st] : undefined;
  const startMs = Date.parse(appointment.startAt);
  const admissionExpired = now >= startMs + 15 * MIN;
  const doctorWindow = now >= startMs && now < startMs + 15 * MIN;
  const live = st === "ACTIVE" || st === "RECONNECTING";
  const closed = st === "ENDED" || st === "CANCELLED";

  const patientWindow = inJoinWindow(appointment.startAt, now);
  const admissionOpen = patientWindow || appointment.status === "IN_PROGRESS";

  const micLevel = useMicLevel(
    effectiveLocalStream,
    !closed && visible && effectiveMedia === "ok" && effectiveMic,
    effectiveStreamRev,
  );
  const ping = classifyPing(rttMs, effectiveCallState);

  const syncDeviceList = useCallback(async () => {
    const next = await listMediaDevices();
    if (!mounted.current) return;
    setDevices(next);
    setSelectedVideoId((cur) => (cur && next.cameras.some((c) => c.deviceId === cur) ? cur : next.cameras[0]?.deviceId ?? ""));
    setSelectedAudioId((cur) => (cur && next.mics.some((m) => m.deviceId === cur) ? cur : next.mics[0]?.deviceId ?? ""));
  }, []);

  // Đồng bộ trạng thái session đang quản lý về state cục bộ để khi rời cuộc gọi không bị chớp "Đang tải…".
  useEffect(() => {
    if (!isManagedActive || !activeCall) return;
    sessionRef.current = activeCall.session;
    setSession(activeCall.session);
  }, [isManagedActive, activeCall?.session]);

  // Báo cho ActiveCallProvider biết màn hình phòng khám của cuộc gọi này đang hiển thị hay bị ẩn.
  useLayoutEffect(() => {
    if (!activeCallCtx || !isManagedActive || !visible) return;
    activeCallCtx.setRoomVisible(appointment.id, true);
    return () => {
      activeCallCtx.setRoomVisible(appointment.id, false);
    };
  }, [activeCallCtx, isManagedActive, visible, appointment.id]);

  // Cập nhật metadata và callback mới nhất khi bác sĩ / bệnh nhân quay lại trang phòng khám.
  useEffect(() => {
    if (!activeCallCtx || !isManagedActive || !activeCall) return;
    activeCallCtx.syncRoomCallbacks(
      appointment.id,
      {
        appointment,
        counterpartName,
        roomPath: roomPath ?? activeCall.meta.roomPath,
        consultationPath,
      },
      notifyManagedSessionChange,
    );
  }, [
    activeCallCtx,
    isManagedActive,
    appointment,
    counterpartName,
    roomPath,
    consultationPath,
    activeCall?.meta.roomPath,
    notifyManagedSessionChange,
  ]);

  const refresh = useCallback(async () => {
    if (!enabled || fetching.current || isManagedActive || (!sessionRef.current && !admissionOpen)) return;
    fetching.current = true;
    try {
      const existing = sessionRef.current;
      let result: TelehealthSession;
      if (existing) {
        result = await getSession(existing.id);
      } else if (appointment.status === "IN_PROGRESS") {
        result = await getAppointmentSession(appointment.id);
      } else {
        try {
          result = await command(`prepare:${appointment.id}`, appointment.id, (key) =>
            prepareSession(appointment.id, key),
          );
        } catch (e) {
          if (!(e instanceof ApiError) || e.status !== 409) throw e;
          result = await getAppointmentSession(appointment.id);
        }
      }
      if (mounted.current) {
        setS(result);
        setError("");
      }
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      fetching.current = false;
    }
  }, [appointment.id, appointment.status, enabled, admissionOpen, isManagedActive, command, setS]);

  useEffect(() => {
    mounted.current = true;
    if (!isManagedActive) {
      void refresh();
    }
    const timer = setInterval(() => {
      if (!isManagedActive && !["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        void refresh();
      }
    }, 5000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      if (speakerTimerRef.current !== undefined) clearTimeout(speakerTimerRef.current);
    };
  }, [refresh, isManagedActive]);

  // Nạp danh sách thiết bị & lắng nghe cắm/rút micro/camera.
  useEffect(() => {
    if (closed) return;
    void syncDeviceList();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md?.addEventListener) return;
    const onChange = () => void syncDeviceList();
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [closed, syncDeviceList]);

  useEffect(() => () => stream.current?.getTracks().forEach((t) => t.stop()), []);

  useEffect(() => {
    if (!isManagedActive && ["ENDED", "CANCELLED"].includes(session?.status ?? "")) {
      setToken(null);
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
      setMedia("idle");
      setLocalStream(null);
      setDeviceNote("");
    }
  }, [session?.status, isManagedActive]);

  // Chế độ chạy độc lập (không có ActiveCallProvider, ví dụ kiểm thử unit / e2e fixture).
  useEffect(() => {
    if (activeCallCtx || !session?.id) return;
    let active = true;
    const engine = new WebRtcCall({
      role,
      session,
      transport: createCallTransport(session.id, role === "PATIENT"),
      onRemoteStream: (value) => {
        if (active && mounted.current) setRemoteStream(value);
      },
      onState: (value) => {
        if (active && mounted.current) setCallState(value);
      },
      onError: (value) => {
        if (active && mounted.current) setCallError(value);
      },
      onToken: (value) => {
        if (active && mounted.current) setToken(value);
      },
      onSession: (value) => {
        if (active && mounted.current) setS(value);
      },
    });
    call.current = engine;
    return () => {
      active = false;
      call.current = null;
      engine.close();
    };
    // Same room keeps its peer across token refresh and status/version changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCallCtx, session?.id, role, callGeneration]);

  useEffect(() => {
    if (activeCallCtx) return;
    if (session) call.current?.updateSession(session);
    if (token && localStream) {
      void call.current?.admit(token, localStream).catch(() => {
        if (mounted.current) setCallError("Không khởi tạo được cuộc gọi. Kiểm tra cấu hình kết nối và thử lại.");
      });
    }
  }, [activeCallCtx, session, token, localStream, callGeneration]);

  useEffect(() => {
    if (video.current) {
      video.current.srcObject = effectiveLocalStream;
      if (effectiveLocalStream) void video.current.play()?.catch(() => {});
    }
  }, [effectiveLocalStream, effectiveStreamRev, layoutMode]);

  useEffect(() => {
    const element = remoteVideo.current;
    if (!element) return;
    element.srcObject = effectiveRemoteStream;
    if (!isManagedActive) {
      setPlayRequired(false);
      if (effectiveRemoteStream) {
        void element.play().catch(() => {
          if (mounted.current && element.srcObject === effectiveRemoteStream) setPlayRequired(true);
        });
      }
    } else if (effectiveRemoteStream) {
      void element.play().catch(() => {});
    }
  }, [effectiveRemoteStream, isManagedActive]);

  useEffect(() => {
    const source = remoteVideo.current;
    const canvas = remoteCanvas.current;
    if (!effectiveCompatDisplay || !effectiveRemoteStream || !source || !canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    // Keep the video playing for audio. Paint the decoded frame through the 2D path.
    const draw = () => {
      if (source.readyState < 2 || !source.videoWidth || !source.videoHeight) return;
      if (canvas.width !== source.videoWidth) canvas.width = source.videoWidth;
      if (canvas.height !== source.videoHeight) canvas.height = source.videoHeight;
      context.drawImage(source, 0, 0);
    };
    draw();
    if (typeof source.requestVideoFrameCallback === "function") {
      const frame = () => {
        draw();
        handle = source.requestVideoFrameCallback(frame);
      };
      let handle = source.requestVideoFrameCallback(frame);
      return () => source.cancelVideoFrameCallback(handle);
    }
    const timer = window.setInterval(draw, 50);
    return () => window.clearInterval(timer);
  }, [effectiveCompatDisplay, effectiveRemoteStream]);

  useEffect(() => {
    if (activeCallCtx) return;
    const online = () => {
      if (call.current && ["ACTIVE", "RECONNECTING"].includes(sessionRef.current?.status ?? "")) {
        void call.current.restart();
      }
    };
    const offline = () => {
      setCallError("Thiết bị đang mất mạng. Cuộc gọi sẽ thử nối lại khi có mạng.");
      setCallState("reconnecting");
    };
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, [activeCallCtx]);

  // Lấy số liệu RTT (Ping) & thống kê video từ WebRTC getStats() khi cuộc gọi đang nối.
  useEffect(() => {
    if (!visible || !live || !effectiveToken) {
      setRttMs(null);
      setVideoStats("");
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const sample = async () => {
      try {
        const stats =
          isManagedActive && activeCallCtx ? await activeCallCtx.getStats() : await call.current?.getStats();
        if (!active || !stats) return;
        let encoded = 0,
          decoded = 0,
          packets = 0;
        let rtt: number | undefined;
        stats.forEach((row) => {
          if (row.kind === "video" && row.type === "outbound-rtp") encoded += row.framesEncoded ?? 0;
          if (row.kind === "video" && row.type === "inbound-rtp") {
            packets += row.packetsReceived ?? 0;
            decoded += row.framesDecoded ?? 0;
          }
          if (row.type === "transport" && row.selectedCandidatePairId) {
            rtt = stats.get(row.selectedCandidatePairId)?.currentRoundTripTime;
          }
        });
        if (rtt == null) {
          stats.forEach((row) => {
            if (row.type === "candidate-pair" && row.nominated && row.currentRoundTripTime != null) {
              rtt = row.currentRoundTripTime;
            }
          });
        }
        const nextRttMs = rtt != null ? Math.round(rtt * 1000) : null;
        setRttMs(nextRttMs);
        if (showStats) {
          const width = remoteVideo.current?.videoWidth ?? 0;
          setVideoStats(
            `Khung hình đã mã hóa: ${encoded} · Gói video đã nhận: ${packets} · Khung hình đã giải mã: ${decoded} · Video hiển thị: ${width}px · RTT: ${nextRttMs == null ? "—" : nextRttMs + " ms"}`,
          );
        }
      } catch {
        if (active && showStats) setVideoStats("Trình duyệt chưa cung cấp số liệu kết nối.");
      } finally {
        if (active) timer = setTimeout(() => void sample(), 2500);
      }
    };
    void sample();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [showStats, visible, live, effectiveToken, isManagedActive, activeCallCtx]);

  const startMedia = async (
    wantVideo = effectiveCam,
  ): Promise<{ stream: MediaStream; cam: boolean; deviceNote: string; facing: "user" | "environment" }> => {
    if (stream.current?.getAudioTracks().some((t) => t.readyState === "live")) {
      return { stream: stream.current, cam: effectiveCam, deviceNote: effectiveDeviceNote, facing: facingMode };
    }
    setMedia("busy");
    setCallError("");
    let resolvedCam = wantVideo;
    let resolvedNote = "";
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Error("unsupported");
      const videoConstraint: boolean | MediaTrackConstraints = !wantVideo
        ? false
        : selectedVideoId
          ? { deviceId: { exact: selectedVideoId } }
          : true;
      const audioConstraint: boolean | MediaTrackConstraints = selectedAudioId
        ? { deviceId: { exact: selectedAudioId } }
        : true;

      let m: MediaStream;
      try {
        m = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: audioConstraint });
      } catch (err) {
        if (!wantVideo) {
          m = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
        } else {
          try {
            m = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
          } catch (fallbackErr) {
            void err;
            void fallbackErr;
            m = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
            resolvedCam = false;
            resolvedNote = "Không mở được camera. Đã chuyển sang cuộc gọi chỉ âm thanh.";
            setCam(false);
            setDeviceNote(resolvedNote);
          }
        }
      }
      if (!mounted.current || ["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        m.getTracks().forEach((t) => t.stop());
        throw Error("closed");
      }
      stream.current?.getTracks().filter((t) => !m.getTracks().includes(t)).forEach((t) => t.stop());
      stream.current = m;
      m.getVideoTracks().forEach((t) => {
        t.enabled = resolvedCam;
      });
      m.getAudioTracks().forEach((t) => {
        t.enabled = effectiveMic;
      });
      const vSettings = m.getVideoTracks()[0]?.getSettings?.();
      const aSettings = m.getAudioTracks()[0]?.getSettings?.();
      const resolvedFacing: "user" | "environment" =
        vSettings?.facingMode === "environment" ? "environment" : "user";
      setFacingMode(resolvedFacing);
      if (vSettings?.deviceId) setSelectedVideoId(vSettings.deviceId);
      if (aSettings?.deviceId) setSelectedAudioId(aSettings.deviceId);
      setLocalStream(m);
      setMedia("ok");
      void syncDeviceList();
      return { stream: m, cam: resolvedCam, deviceNote: resolvedNote, facing: resolvedFacing };
    } catch {
      setMedia("denied");
      throw Error("Không mở được micro. Hãy cấp quyền thiết bị rồi thử lại.");
    }
  };

  const toggleCam = async () => {
    if (isManagedActive && activeCallCtx) {
      await activeCallCtx.toggleCam();
      return;
    }
    if (!stream.current) {
      setCam(!cam);
      return;
    }
    const tracks = stream.current.getVideoTracks();
    if (tracks.length) {
      tracks.forEach((t) => {
        t.enabled = !cam;
      });
      setCam(!cam);
      return;
    }
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        video: selectedVideoId ? { deviceId: { exact: selectedVideoId } } : true,
        audio: false,
      });
      if (!mounted.current || ["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        camera.getTracks().forEach((t) => t.stop());
        return;
      }
      camera.getVideoTracks().forEach((t) => stream.current!.addTrack(t));
      await call.current?.replaceLocalStream(stream.current);
      setCam(true);
      setCallError("");
      setDeviceNote("");
      setLocalStreamRev((n) => n + 1);
      void syncDeviceList();
    } catch {
      setCallError("Không mở được camera. Bạn vẫn có thể tiếp tục bằng âm thanh.");
    }
  };

  const toggleMic = () => {
    if (isManagedActive && activeCallCtx) {
      activeCallCtx.toggleMic();
      return;
    }
    const n = !mic;
    setMic(n);
    stream.current?.getAudioTracks().forEach((t) => (t.enabled = n));
  };

  const handleSelectCamera = async (deviceId: string) => {
    setSelectedVideoId(deviceId);
    if (isManagedActive && activeCallCtx) {
      await activeCallCtx.switchVideoDevice(deviceId);
      return;
    }
    if (!stream.current || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const nextCam = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: deviceId } },
        audio: false,
      });
      if (!mounted.current || ["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        nextCam.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current.getVideoTracks().forEach((t) => {
        stream.current!.removeTrack(t);
        t.stop();
      });
      const addedTracks = nextCam.getVideoTracks();
      addedTracks.forEach((t) => {
        t.enabled = true;
        stream.current!.addTrack(t);
      });
      const settings = addedTracks[0]?.getSettings?.();
      if (settings?.facingMode === "environment" || settings?.facingMode === "user") {
        setFacingMode(settings.facingMode);
      }
      await call.current?.replaceLocalStream(stream.current);
      setCam(true);
      setCallError("");
      setDeviceNote("");
      setLocalStreamRev((n) => n + 1);
    } catch {
      setCallError("Không đổi được camera. Kiểm tra thiết bị và thử lại.");
    }
  };

  const handleSelectMic = async (deviceId: string) => {
    setSelectedAudioId(deviceId);
    if (isManagedActive && activeCallCtx) {
      await activeCallCtx.switchAudioDevice(deviceId);
      return;
    }
    if (!stream.current || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const nextMic = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId } },
        video: false,
      });
      if (!mounted.current || ["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        nextMic.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current.getAudioTracks().forEach((t) => {
        stream.current!.removeTrack(t);
        t.stop();
      });
      nextMic.getAudioTracks().forEach((t) => {
        t.enabled = mic;
        stream.current!.addTrack(t);
      });
      await call.current?.replaceLocalStream(stream.current);
      setCallError("");
      setLocalStreamRev((n) => n + 1);
    } catch {
      setCallError("Không đổi được micro. Kiểm tra thiết bị và thử lại.");
    }
  };

  const handleSwitchFrontRear = async () => {
    if (isManagedActive && activeCallCtx) {
      await activeCallCtx.switchVideoDevice();
      return;
    }
    if (!stream.current || !navigator.mediaDevices?.getUserMedia) return;
    const nextFacing = facingMode === "user" ? "environment" : "user";
    try {
      const nextCam = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { exact: nextFacing } },
        audio: false,
      });
      if (!mounted.current || ["ENDED", "CANCELLED"].includes(sessionRef.current?.status ?? "")) {
        nextCam.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current.getVideoTracks().forEach((t) => {
        stream.current!.removeTrack(t);
        t.stop();
      });
      const addedTracks = nextCam.getVideoTracks();
      addedTracks.forEach((t) => {
        t.enabled = true;
        stream.current!.addTrack(t);
      });
      await call.current?.replaceLocalStream(stream.current);
      const settings = addedTracks[0]?.getSettings?.();
      if (settings?.deviceId) setSelectedVideoId(settings.deviceId);
      setFacingMode(settings?.facingMode === "environment" ? "environment" : nextFacing);
      setCam(true);
      setCallError("");
      setDeviceNote("");
      setLocalStreamRev((n) => n + 1);
    } catch {
      if (devices.cameras.length > 1) {
        const idx = devices.cameras.findIndex((c) => c.deviceId === effectiveVideoId);
        const next = devices.cameras[(idx + 1) % devices.cameras.length];
        await handleSelectCamera(next.deviceId);
      } else {
        setDeviceNote("Thiết bị hiện chỉ có 1 camera.");
      }
    }
  };

  const handleTestSpeaker = async () => {
    if (testingSpeaker) return;
    setTestingSpeaker(true);
    const ok = await playSpeakerTestTone();
    if (!ok && mounted.current) {
      setCallError("Trình duyệt đang chặn phát âm thanh thử loa.");
    }
    if (speakerTimerRef.current !== undefined) clearTimeout(speakerTimerRef.current);
    speakerTimerRef.current = setTimeout(() => {
      if (mounted.current) setTestingSpeaker(false);
    }, 1100);
  };

  const stopPreview = () => {
    if (isManagedActive || effectiveToken) return;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    setLocalStream(null);
    setMedia("idle");
    setDeviceNote("");
    setCallError("");
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
      if (e instanceof ApiError && e.status === 409) void refresh();
    } finally {
      setBusy(false);
    }
  };

  const defaultRoomPath =
    roomPath ?? (role === "DOCTOR" ? `/doctor/telehealth/${appointment.id}` : `/patient/telehealth?appointmentId=${appointment.id}`);

  const join = () =>
    run(async () => {
      if (!effectiveSession || otherActiveCall) return;
      const acquired = await startMedia(effectiveCam);
      const tok = await joinSession(effectiveSession.id, role === "PATIENT");
      if (activeCallCtx) {
        let latest = effectiveSession;
        try {
          latest = await getSession(effectiveSession.id);
        } catch {
          // Giữ phiên hiện có nếu yêu cầu làm mới phụ không thành công.
        }
        if (mounted.current) {
          setS(latest);
          setError("");
        }
        if (["ENDED", "CANCELLED"].includes(latest.status)) {
          acquired.stream.getTracks().forEach((t) => t.stop());
          stream.current = null;
          setLocalStream(null);
          setMedia("idle");
          return;
        }
        stream.current = null;
        setLocalStream(null);
        setMedia("idle");
        activeCallCtx.activateCall({
          meta: {
            role,
            appointment,
            counterpartName,
            roomPath: defaultRoomPath,
            consultationPath,
          },
          session: latest,
          token: tok,
          localStream: acquired.stream,
          cam: acquired.cam,
          mic: effectiveMic,
          deviceNote: acquired.deviceNote,
          facingMode: acquired.facing,
          onSessionChange: notifyManagedSessionChange,
        });
        toast.success("Đã vào phòng chờ.");
        return;
      }
      setToken(tok);
      await refresh();
      toast.success("Đã vào phòng chờ.");
    });

  const start = () =>
    run(async () => {
      if (!effectiveSession || otherActiveCall) return;
      const acquired = await startMedia(effectiveCam);
      const started = await command(`start:${effectiveSession.id}`, { version: effectiveSession.version }, (key) =>
        startSession(effectiveSession.id, effectiveSession.version, key),
      );
      setS(started);
      const tok = await joinSession(started.id, role === "PATIENT");
      if (activeCallCtx) {
        stream.current = null;
        setLocalStream(null);
        setMedia("idle");
        activeCallCtx.activateCall({
          meta: {
            role,
            appointment,
            counterpartName,
            roomPath: defaultRoomPath,
            consultationPath,
          },
          session: started,
          token: tok,
          localStream: acquired.stream,
          cam: acquired.cam,
          mic: effectiveMic,
          deviceNote: acquired.deviceNote,
          facingMode: acquired.facing,
          onSessionChange: notifyManagedSessionChange,
        });
        toast.success("Đã bắt đầu phiên khám từ xa.");
        return;
      }
      setToken(tok);
      toast.success("Đã bắt đầu phiên khám từ xa.");
    });

  const end = async () => {
    if (isManagedActive && activeCallCtx) {
      const ended = await activeCallCtx.end();
      if (ended) {
        setS(ended);
        setConfirmEnd(false);
      }
      return;
    }
    await run(async () => {
      if (!effectiveSession) return;
      setS(
        await command(`end:${effectiveSession.id}`, { version: effectiveSession.version }, (key) =>
          endSession(effectiveSession.id, effectiveSession.version, key),
        ),
      );
      setToken(null);
      setConfirmEnd(false);
      toast.success("Đã kết thúc phiên. Hãy hoàn tất hồ sơ bệnh án và lần khám.");
    });
  };

  const doLeave = () => {
    if (isManagedActive && activeCallCtx) {
      activeCallCtx.leave();
      return;
    }
    call.current?.close();
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    setToken(null);
    setLocalStream(null);
    setRemoteStream(null);
    setMedia("idle");
    setCallGeneration((n) => n + 1);
  };

  const handleRestart = async () => {
    if (isManagedActive && activeCallCtx) {
      await activeCallCtx.restart();
      return;
    }
    await call.current?.restart();
  };

  const handleEnableAudio = () => {
    if (isManagedActive && activeCallCtx) {
      activeCallCtx.enableAudio();
      return;
    }
    void remoteVideo.current
      ?.play()
      .then(() => setPlayRequired(false))
      .catch(() => setCallError("Hãy cho phép trình duyệt phát âm thanh."));
  };

  const handleToggleCompat = () => {
    if (isManagedActive && activeCallCtx) {
      activeCallCtx.setCompatDisplay((value) => !value);
      return;
    }
    setCompatDisplay((value) => !value);
  };

  const canPatientJoin =
    role === "PATIENT" &&
    !closed &&
    !otherActiveCall &&
    (((st === "CREATED" || st === "WAITING") && patientWindow && consent) || (live && consent));
  const canDoctorStart = role === "DOCTOR" && st === "WAITING" && doctorWindow && !otherActiveCall;
  const canDoctorEnter = role === "DOCTOR" && live && !effectiveToken && !otherActiveCall;

  let hint = "";
  if (!st && !admissionOpen && enabled) {
    hint = admissionExpired
      ? "Đã qua thời gian vào phòng. Hãy chọn lịch khám khác."
      : `Phòng chờ mở lúc ${formatTime(new Date(startMs - 10 * MIN).toISOString())}.`;
  }
  if (role === "PATIENT" && st === "CREATED" && !patientWindow) {
    hint = `Phòng chờ mở từ ${formatTime(new Date(startMs - 10 * MIN).toISOString())} đến ${formatTime(new Date(startMs + 15 * MIN).toISOString())}.`;
  }
  if (role === "PATIENT" && st === "WAITING") {
    hint = effectiveToken
      ? "Bạn đã vào phòng chờ. Vui lòng chờ bác sĩ bắt đầu phiên khám."
      : "Phòng chờ đã mở. Xác nhận đồng ý và bấm Tham gia phòng chờ để kết nối.";
  }
  if (role === "DOCTOR" && st === "CREATED") hint = "Chờ bệnh nhân vào phòng chờ (từ 10 phút trước giờ hẹn).";
  if (role === "DOCTOR" && st === "WAITING" && !doctorWindow) {
    hint = `Chỉ bắt đầu trong khoảng ${formatTime(appointment.startAt)}–${formatTime(new Date(startMs + 15 * MIN).toISOString())}.`;
  }

  const isLiveHud = Boolean(live && effectiveToken);
  const canFlipFrontRear = supportsFrontRearSwitch(effectiveLocalStream, devices.cameras);

  const stageModeClass = closed
    ? " closed"
    : effectiveRemoteStream
      ? layoutMode === "focus"
        ? " studio-focus"
        : " studio-grid"
      : " studio-waiting" + (isLiveHud ? " is-live" : "");

  const micStatusLabel =
    effectiveMedia === "ok" ? (effectiveMic ? "Đang thu âm" : "Đang tắt") : "Chưa bật";

  return (
    <div>
      <PendingBackend feature="telehealth" />
      {otherActiveCall && (
        <Notice
          tone="warn"
          actions={
            <span className="row" style={{ gap: 8 }}>
              <button type="button" className="btn sm primary" onClick={() => activeCallCtx?.goToActiveRoom()}>
                Quay lại cuộc gọi đang mở
              </button>
              <button type="button" className="btn sm" onClick={() => setConfirmSwitchLeave(true)}>
                Rời cuộc gọi cũ
              </button>
            </span>
          }
        >
          <span>
            Bạn đang trong cuộc gọi với <b>{otherActiveCall.meta.counterpartName}</b> (
            <span className="mono">{apptCode(otherActiveCall.meta.appointment.id)}</span>). Cần rời cuộc gọi đang mở trước
            khi tham gia ca khác.
          </span>
        </Notice>
      )}
      {effectiveError && <Notice tone="error">{effectiveError}</Notice>}
      {effectiveCallError && <Notice tone="warn">{effectiveCallError}</Notice>}
      {effectiveDeviceNote && <Notice tone="info">{effectiveDeviceNote}</Notice>}
      <div className="video-layout">
        <div>
          <div className={"stage" + stageModeClass}>
            {!closed && (
              <div className="stage-hud">
                <div className="stage-hud-left">
                  {isLiveHud && (
                    <span className="hud-pill hud-status">
                      <i
                        className={
                          "mini-call-dot " +
                          (effectiveCallState === "connected"
                            ? "live"
                            : effectiveCallState === "failed"
                              ? "err"
                              : "wait")
                        }
                        aria-hidden="true"
                      />
                      <span role="status" data-testid="call-state">
                        {STATE_LABEL[effectiveCallState]}
                      </span>
                    </span>
                  )}
                </div>
                <div className="stage-hud-right">
                  {isLiveHud && (
                    <span
                      className={`hud-pill ping-pill ${ping.tone}`}
                      data-testid="call-ping"
                      title="Độ trễ kết nối (Ping): < 120 ms Tốt · 120–250 ms Trung bình · > 250 ms Yếu"
                    >
                      <span className="sig-bars" aria-hidden="true">
                        <i className={ping.bars >= 1 ? "on" : ""} />
                        <i className={ping.bars >= 2 ? "on" : ""} />
                        <i className={ping.bars >= 3 ? "on" : ""} />
                      </span>
                      <span>
                        {ping.label}
                        {ping.rttText !== "—" ? ` · ${ping.rttText}` : ""}
                      </span>
                    </span>
                  )}
                  {effectiveRemoteStream && (
                    <button
                      type="button"
                      className="hud-pill hud-btn"
                      onClick={() => setLayoutMode((m) => (m === "focus" ? "grid" : "focus"))}
                      aria-label={layoutMode === "focus" ? "Chuyển sang chế độ chia đôi" : "Chuyển sang chế độ tiêu điểm"}
                      title={layoutMode === "focus" ? "Chia đôi" : "Tiêu điểm"}
                    >
                      {layoutMode === "focus" ? (
                        <>
                          <Columns2 size={13} aria-hidden /> Chia đôi
                        </>
                      ) : (
                        <>
                          <Maximize2 size={13} aria-hidden /> Tiêu điểm
                        </>
                      )}
                    </button>
                  )}
                  {effectiveMedia === "ok" && effectiveCam && canFlipFrontRear && (
                    <button
                      type="button"
                      className="hud-pill hud-btn hud-icon-btn"
                      onClick={() => void handleSwitchFrontRear()}
                      disabled={effectiveBusy}
                      aria-label="Đổi cam trước/sau"
                      title="Đổi cam trước/sau"
                    >
                      <SwitchCamera size={15} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="tiles">
              <div className={"tile remote-tile" + (effectiveRemoteStream ? "" : " hidden-video")}>
                <video
                  ref={remoteVideo}
                  autoPlay
                  playsInline
                  muted={isManagedActive}
                  aria-label="Hình ảnh người tham gia"
                  data-testid="remote-video"
                />
                {effectiveCompatDisplay && effectiveRemoteStream && (
                  <canvas
                    ref={remoteCanvas}
                    aria-label="Video tương thích"
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
                  />
                )}
                {!effectiveRemoteStream && (
                  <div className="tile-empty">
                    <Video size={closed || layoutMode === "grid" ? 30 : 18} aria-hidden />
                    <div>
                      <p>{counterpartName}</p>
                      <small>
                        {st === "ENDED"
                          ? "Phiên khám đã kết thúc"
                          : st === "CANCELLED"
                            ? "Phiên khám đã hủy"
                            : STATE_LABEL[effectiveCallState]}
                      </small>
                    </div>
                  </div>
                )}
                {(closed || effectiveRemoteStream) && <span className="tag">{counterpartName}</span>}
              </div>

              <div className={"tile local-tile" + (effectiveMedia === "ok" && effectiveCam ? "" : " hidden-video")}>
                <video
                  ref={video}
                  data-testid="local-video"
                  className={effectiveMirror ? "mirror" : undefined}
                  autoPlay
                  muted
                  playsInline
                  aria-label="Camera của bạn"
                />
                {(effectiveMedia !== "ok" || !effectiveCam) && (
                  <div className="tile-empty">
                    <CameraOff size={30} aria-hidden />
                    <p style={{ margin: "8px 0 0" }}>
                      {st === "ENDED"
                        ? "Camera & micro đã đóng"
                        : st === "CANCELLED"
                          ? "Phiên khám đã hủy"
                          : effectiveMedia === "ok"
                            ? "Camera đang tắt"
                            : effectiveMedia === "denied"
                              ? "Không mở được camera/micro"
                              : "Chưa kiểm tra thiết bị"}
                    </p>
                  </div>
                )}
                <span className="tag">Bạn</span>
              </div>
            </div>

            <div className="controls">
              <div className="controls-group">
                <button
                  type="button"
                  className={"control" + (!effectiveMic ? " off" : "")}
                  onClick={toggleMic}
                  disabled={closed || effectiveBusy}
                  aria-label={effectiveMic ? "Tắt micro" : "Bật micro"}
                  aria-pressed={!effectiveMic}
                  title={effectiveMic ? "Tắt micro" : "Bật micro"}
                >
                  {effectiveMic ? <Mic size={16} aria-hidden /> : <MicOff size={16} aria-hidden />}
                </button>
                <button
                  type="button"
                  className={"control" + (!effectiveCam ? " off" : "")}
                  onClick={() => void toggleCam()}
                  disabled={closed || effectiveBusy}
                  aria-label={effectiveCam ? "Tắt camera" : "Bật camera"}
                  aria-pressed={!effectiveCam}
                  title={effectiveCam ? "Tắt camera" : "Bật camera"}
                >
                  {effectiveCam ? <Camera size={16} aria-hidden /> : <CameraOff size={16} aria-hidden />}
                </button>
                {live && effectiveToken && (
                  <button
                    type="button"
                    className="control"
                    onClick={() => void handleRestart()}
                    disabled={effectiveBusy}
                  >
                    <RefreshCw size={15} aria-hidden /> Kết nối lại
                  </button>
                )}
              </div>
              {((effectiveToken && !closed) || (role === "DOCTOR" && live)) && (
                <div className="controls-group controls-exit">
                  {effectiveToken && !closed && (
                    <button
                      type="button"
                      className="control"
                      onClick={() => (activeCallCtx && isManagedActive ? setConfirmLeave(true) : doLeave())}
                      disabled={effectiveBusy}
                    >
                      Rời cuộc gọi
                    </button>
                  )}
                  {role === "DOCTOR" && live && (
                    <button
                      type="button"
                      className="control end"
                      onClick={() => setConfirmEnd(true)}
                      disabled={effectiveBusy}
                    >
                      <PhoneOff size={16} aria-hidden /> Kết thúc phiên
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {(effectivePlayRequired || effectiveRemoteStream || (live && effectiveToken)) && (
            <div className="stage-meta">
              {effectivePlayRequired && (
                <button type="button" className="btn sm primary" onClick={handleEnableAudio}>
                  Bật âm thanh cuộc gọi
                </button>
              )}
              {effectiveRemoteStream && (
                <button
                  type="button"
                  className="btn sm"
                  aria-pressed={effectiveCompatDisplay}
                  onClick={handleToggleCompat}
                >
                  {effectiveCompatDisplay ? "Dùng hiển thị chuẩn" : "Dùng hiển thị tương thích"}
                </button>
              )}
              {live && effectiveToken && (
                <details className="rtc-details" onToggle={(event) => setShowStats(event.currentTarget.open)}>
                  <summary>Thông tin kết nối video</summary>
                  <p>{videoStats || "Đang lấy số liệu kết nối…"}</p>
                </details>
              )}
            </div>
          )}

          {effectiveMedia === "denied" && (
            <div style={{ marginTop: 10 }}>
              <Notice tone="warn">
                Không mở được camera hoặc micro. Hãy kiểm tra thiết bị và quyền truy cập của trình duyệt.
              </Notice>
            </div>
          )}
        </div>

        <aside className="panel telehealth-aside">
          <div className="panel-head th-aside-head">
            <h2>Phiên khám từ xa</h2>
            {sInfo ? (
              <Pill tone={sInfo.tone}>{sInfo.label}</Pill>
            ) : (
              <Pill>
                {effectiveError
                  ? "Không tải được phiên"
                  : !enabled
                    ? "Chưa kết nối"
                    : admissionOpen
                      ? "Đang tải…"
                      : admissionExpired
                        ? "Hết giờ vào phòng"
                        : "Chưa mở phòng"}
              </Pill>
            )}
          </div>

          <div className="th-meta-list">
            <div className="th-meta-row th-meta-row-inline">
              <span className="th-meta-pair">
                <Calendar size={14} aria-hidden />
                <span>{formatDate(appointment.startAt)}</span>
              </span>
              <span className="th-meta-pair">
                <Clock size={14} aria-hidden />
                <span>
                  {formatTime(appointment.startAt)}–{formatTime(appointment.endAt)}
                </span>
              </span>
            </div>
            <div className="th-meta-row">
              <UserRound size={14} aria-hidden />
              <b>{counterpartName}</b>
            </div>
          </div>

          {hint && (
            <Notice>
              <span>{hint}</span>
            </Notice>
          )}

          {!closed && (
            <div className="th-device-box">
              <div className="th-device-head">
                <b>Kiểm tra thiết bị</b>
                {effectiveToken ? (
                  <Pill tone="ok">Thiết bị đang bật</Pill>
                ) : effectiveMedia === "ok" ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={stopPreview}
                    disabled={effectiveBusy}
                  >
                    Dừng kiểm tra
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn sm soft"
                    onClick={() => void run(async () => { await startMedia(); })}
                    disabled={effectiveMedia === "busy" || closed || effectiveBusy || Boolean(otherActiveCall)}
                  >
                    {effectiveMedia === "busy" ? "Đang kiểm tra…" : "Kiểm tra camera & micro"}
                  </button>
                )}
              </div>

              <div className="mic-meter">
                <div className="mic-meter-top">
                  <span className="th-dev-label">
                    <Mic size={14} aria-hidden /> Micro
                  </span>
                  <span className={"mic-status " + (effectiveMedia === "ok" && effectiveMic ? "ok" : "")}>
                    {micStatusLabel}
                  </span>
                </div>
                <div
                  className="mic-bars"
                  role="progressbar"
                  aria-label="Mức âm lượng micro"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={micLevel}
                >
                  {MIC_BAR_INDEXES.map((threshold) => (
                    <i key={threshold} className={micLevel >= threshold ? "active" : ""} />
                  ))}
                </div>
              </div>

              <div className="th-speaker-row">
                <span className="th-dev-label">
                  <Volume2 size={14} aria-hidden /> Loa
                </span>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void handleTestSpeaker()}
                  disabled={testingSpeaker}
                >
                  {testingSpeaker ? "Đang phát chuông…" : "Thử loa"}
                </button>
              </div>

              {!otherActiveCall && (devices.cameras.length > 0 || devices.mics.length > 0 || (effectiveMedia === "ok" && effectiveCam)) && (
                <>
                  <button
                    type="button"
                    className="th-settings-toggle"
                    aria-expanded={showDeviceSettings}
                    onClick={() => setShowDeviceSettings((v) => !v)}
                  >
                    <span className="th-dev-label">
                      <Settings2 size={14} aria-hidden /> Cài đặt thiết bị
                    </span>
                    {showDeviceSettings ? <ChevronUp size={15} aria-hidden /> : <ChevronDown size={15} aria-hidden />}
                  </button>
                  {showDeviceSettings && (
                    <div className="th-device-selects">
                      {(devices.cameras.length > 0 || (effectiveMedia === "ok" && effectiveCam)) && (
                        <div className="th-select-field">
                          <div className="th-select-head">
                            <label htmlFor={devices.cameras.length > 0 ? camSelectId : undefined}>Camera</label>
                            {effectiveMedia === "ok" && effectiveCam && (
                              <button
                                type="button"
                                className={"th-mirror-btn" + (effectiveMirror ? " on" : "")}
                                onClick={() => setMirror((v) => !v)}
                                disabled={effectiveBusy}
                                aria-label="Lật gương camera"
                                aria-pressed={effectiveMirror}
                              >
                                <FlipHorizontal2 size={13} aria-hidden /> Lật gương
                              </button>
                            )}
                          </div>
                          {devices.cameras.length > 0 && (
                            <select
                              id={camSelectId}
                              className="field"
                              aria-label="Chọn camera"
                              value={effectiveVideoId}
                              disabled={effectiveBusy}
                              onChange={(e) => void handleSelectCamera(e.target.value)}
                            >
                              {devices.cameras.map((d) => (
                                <option key={d.deviceId} value={d.deviceId}>
                                  {d.label}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      )}
                      {devices.mics.length > 0 && (
                        <div className="th-select-field">
                          <label htmlFor={micSelectId}>Micro</label>
                          <select
                            id={micSelectId}
                            className="field"
                            aria-label="Chọn micro"
                            value={effectiveAudioId}
                            disabled={effectiveBusy}
                            onChange={(e) => void handleSelectMic(e.target.value)}
                          >
                            {devices.mics.map((d) => (
                              <option key={d.deviceId} value={d.deviceId}>
                                {d.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {!effectiveLocalStream && (
                <label className="chk" style={{ marginTop: 2 }}>
                  <input
                    type="checkbox"
                    checked={!effectiveCam}
                    onChange={(e) => setCam(!e.target.checked)}
                  />
                  Chỉ âm thanh
                </label>
              )}
            </div>
          )}

          <div className="th-action-box">
            {role === "PATIENT" && !closed && (
              <label className="chk">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                Tôi đồng ý tham gia buổi khám từ xa này.
              </label>
            )}
            {role === "PATIENT" && (
              <button
                type="button"
                className={"btn block" + (closed ? "" : " primary")}
                disabled={!enabled || effectiveBusy || !canPatientJoin || Boolean(effectiveToken)}
                onClick={() => void join()}
              >
                <LogIn size={16} aria-hidden /> {effectiveToken ? "Đã tham gia phòng" : "Tham gia phòng chờ"}
              </button>
            )}
            {role === "DOCTOR" && (
              <div className="stack">
                <button
                  type="button"
                  className={"btn block" + (closed ? "" : " primary")}
                  disabled={!enabled || effectiveBusy || !canDoctorStart}
                  onClick={() => void start()}
                >
                  <PlayCircle size={16} aria-hidden /> {live && effectiveToken ? "Đang trong phiên khám" : "Bắt đầu phiên khám"}
                </button>
                {canDoctorEnter && (
                  <button type="button" className="btn block" disabled={effectiveBusy} onClick={() => void join()}>
                    <LogIn size={16} aria-hidden /> Vào lại phòng
                  </button>
                )}
              </div>
            )}
            {effectiveToken && (
              <p className="muted">Quyền tham gia hết hạn lúc {formatTime(effectiveToken.expiresAt)}.</p>
            )}
            {closed && <Notice tone="ok">Phiên đã kết thúc. Kết thúc cuộc gọi không tự hoàn tất lần khám.</Notice>}
            <p className="muted">
              Rời cuộc gọi không tự kết thúc lần khám. Việc hoàn tất bệnh án và lần khám do bác sĩ thực hiện riêng.
            </p>
          </div>
        </aside>
      </div>

      {confirmLeave && (
        <ConfirmDialog
          title="Rời cuộc gọi tạm thời?"
          confirmLabel="Rời cuộc gọi"
          busy={effectiveBusy}
          message="Bạn sẽ ngắt âm thanh và hình ảnh trên thiết bị này. Phiên khám từ xa vẫn tiếp tục và bạn có thể vào lại phòng bất kỳ lúc nào."
          onCancel={() => setConfirmLeave(false)}
          onConfirm={() => {
            setConfirmLeave(false);
            doLeave();
          }}
        />
      )}
      {confirmSwitchLeave && otherActiveCall && (
        <ConfirmDialog
          title="Rời cuộc gọi đang mở?"
          confirmLabel="Rời cuộc gọi cũ"
          danger
          message={`Cuộc gọi hiện tại với ${otherActiveCall.meta.counterpartName} sẽ ngắt kết nối trên thiết bị này để bạn tham gia ca khác.`}
          onCancel={() => setConfirmSwitchLeave(false)}
          onConfirm={() => {
            setConfirmSwitchLeave(false);
            activeCallCtx?.leave();
          }}
        />
      )}
      {confirmEnd && (
        <ConfirmDialog
          title="Kết thúc phiên khám từ xa?"
          danger
          confirmLabel="Kết thúc phiên"
          busy={effectiveBusy}
          error={effectiveError}
          message="Phòng sẽ đóng ngay và không cấp token mới. Việc hoàn tất bệnh án và lần khám vẫn cần thực hiện riêng."
          onCancel={() => setConfirmEnd(false)}
          onConfirm={() => void end()}
        />
      )}
    </div>
  );
}
