import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Camera, CameraOff, FileText, Maximize2, Mic, MicOff, Minimize2, Video, Volume2 } from "lucide-react";
import { useNow } from "@/core/useAsync";
import type { CallState } from "@/core/webrtc";
import { useOptionalActiveCall, type ActiveCallContextValue, type ActiveCallRecord } from "./ActiveCallContext";

const MINI_STATE_LABEL: Record<CallState, string> = {
  idle: "Chưa tham gia",
  connecting: "Đang kết nối",
  connected: "Đã kết nối",
  reconnecting: "Đang nối lại",
  failed: "Chưa kết nối được",
  closed: "Đã rời cuộc gọi",
};

function formatDuration(totalSec: number): string {
  const s = Math.max(0, totalSec);
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Cửa sổ video thu nhỏ (Mini PiP) hiển thị khi đang tham gia cuộc gọi nhưng chuyển sang trang khác.
 * Cố ý không đặt nút "Kết thúc phiên" hay "Rời cuộc gọi" để tránh bấm nhầm.
 */
export function MiniCallWidget() {
  const activeCallCtx = useOptionalActiveCall();
  const activeCall = activeCallCtx?.activeCall ?? null;
  const visible = Boolean(activeCallCtx && activeCall && activeCallCtx.hasLiveCall && !activeCallCtx.isRoomVisible);

  if (!visible || !activeCall || !activeCallCtx) return null;

  return <MiniCallWidgetBody activeCallCtx={activeCallCtx} activeCall={activeCall} />;
}

function MiniCallWidgetBody({
  activeCallCtx,
  activeCall,
}: {
  activeCallCtx: ActiveCallContextValue;
  activeCall: ActiveCallRecord;
}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const now = useNow(1000).getTime();
  const miniVideoRef = useRef<HTMLVideoElement>(null);
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 640 : false,
  );

  useEffect(() => {
    document.body.dataset.miniCall = collapsed ? "collapsed" : "open";
    return () => {
      delete document.body.dataset.miniCall;
    };
  }, [collapsed]);

  useEffect(() => {
    const el = miniVideoRef.current;
    if (!el || collapsed) return;
    const remote = activeCall.remoteStream ?? null;
    if (el.srcObject !== remote) el.srcObject = remote;
    if (remote) void el.play().catch(() => undefined);
  }, [collapsed, activeCall.remoteStream]);

  const { meta, session, callState, cam, mic, remoteStream, playRequired, joinedAt } = activeCall;
  const duration = formatDuration(Math.floor((now - joinedAt) / 1000));
  const dotTone =
    callState === "connected"
      ? "live"
      : callState === "failed"
        ? "err"
        : "wait";
  const waitingLabel = session.status === "WAITING" ? "Đang chờ bác sĩ bắt đầu" : MINI_STATE_LABEL[callState];
  const showConsultBtn =
    meta.role === "DOCTOR" && Boolean(meta.consultationPath) && pathname !== meta.consultationPath;

  if (collapsed) {
    return (
      <aside className="mini-call collapsed" role="region" aria-label="Cuộc gọi đang diễn ra" data-testid="mini-call">
        <div className="mini-call-head">
          <div className="mini-call-title">
            <span className={`mini-call-dot ${dotTone}`} aria-hidden="true" />
            <b title={meta.counterpartName}>{meta.counterpartName}</b>
            <span className="mini-call-time">{duration}</span>
          </div>
          <div className="mini-call-quick">
            <button
              type="button"
              className={"mini-call-icon" + (!mic ? " off" : "")}
              onClick={activeCallCtx.toggleMic}
              aria-label={mic ? "Tắt micro" : "Bật micro"}
              aria-pressed={!mic}
              title={mic ? "Tắt micro" : "Bật micro"}
            >
              {mic ? <Mic size={14} aria-hidden /> : <MicOff size={14} aria-hidden />}
            </button>
            <button
              type="button"
              className={"mini-call-icon" + (!cam ? " off" : "")}
              onClick={() => void activeCallCtx.toggleCam()}
              aria-label={cam ? "Tắt camera" : "Bật camera"}
              aria-pressed={!cam}
              title={cam ? "Tắt camera" : "Bật camera"}
            >
              {cam ? <Camera size={14} aria-hidden /> : <CameraOff size={14} aria-hidden />}
            </button>
            {playRequired && (
              <button
                type="button"
                className="mini-call-icon warn"
                onClick={activeCallCtx.enableAudio}
                aria-label="Bật âm thanh"
                title="Bật âm thanh"
              >
                <Volume2 size={14} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="mini-call-icon"
              onClick={() => setCollapsed(false)}
              aria-label="Mở rộng video thu nhỏ"
              title="Mở rộng video thu nhỏ"
            >
              <Maximize2 size={14} aria-hidden />
            </button>
            <button
              type="button"
              className="btn sm primary"
              onClick={() => navigate(meta.roomPath)}
            >
              Về phòng
            </button>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="mini-call" role="region" aria-label="Cuộc gọi đang diễn ra" data-testid="mini-call">
      <div className="mini-call-head">
        <div className="mini-call-title">
          <span className={`mini-call-dot ${dotTone}`} aria-hidden="true" />
          <b title={meta.counterpartName}>{meta.counterpartName}</b>
          <span className="mini-call-time">{duration}</span>
        </div>
        <button
          type="button"
          className="mini-call-icon"
          onClick={() => setCollapsed(true)}
          aria-label="Thu gọn cửa sổ cuộc gọi"
          title="Thu gọn thành thanh nhỏ"
        >
          <Minimize2 size={14} aria-hidden />
        </button>
      </div>

      <div
        className={"mini-call-video" + (remoteStream ? "" : " hidden-video")}
        onClick={() => navigate(meta.roomPath)}
        role="button"
        tabIndex={0}
        aria-label="Quay lại phòng khám từ xa"
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            navigate(meta.roomPath);
          }
        }}
      >
        <video ref={miniVideoRef} muted autoPlay playsInline aria-label="Video thu nhỏ cuộc gọi" />
        {!remoteStream && (
          <div className="mini-call-empty">
            <Video size={20} aria-hidden />
            <span>{waitingLabel}</span>
          </div>
        )}
        {playRequired && (
          <button
            type="button"
            className="btn sm primary mini-call-sound"
            onClick={(e) => {
              e.stopPropagation();
              activeCallCtx.enableAudio();
            }}
          >
            <Volume2 size={13} aria-hidden /> Bật âm thanh
          </button>
        )}
      </div>

      <div className="mini-call-actions">
        <button
          type="button"
          className={"mini-call-icon" + (!mic ? " off" : "")}
          onClick={activeCallCtx.toggleMic}
          aria-label={mic ? "Tắt micro" : "Bật micro"}
          aria-pressed={!mic}
          title={mic ? "Tắt micro" : "Bật micro"}
        >
          {mic ? <Mic size={14} aria-hidden /> : <MicOff size={14} aria-hidden />}
        </button>
        <button
          type="button"
          className={"mini-call-icon" + (!cam ? " off" : "")}
          onClick={() => void activeCallCtx.toggleCam()}
          aria-label={cam ? "Tắt camera" : "Bật camera"}
          aria-pressed={!cam}
          title={cam ? "Tắt camera" : "Bật camera"}
        >
          {cam ? <Camera size={14} aria-hidden /> : <CameraOff size={14} aria-hidden />}
        </button>
        {showConsultBtn && meta.consultationPath && (
          <button
            type="button"
            className="btn sm"
            onClick={() => navigate(meta.consultationPath!)}
            title="Mở hồ sơ ca đang khám"
          >
            <FileText size={13} aria-hidden /> Hồ sơ
          </button>
        )}
        <button
          type="button"
          className="btn sm primary mini-call-back"
          onClick={() => navigate(meta.roomPath)}
        >
          Về phòng
        </button>
      </div>
    </aside>
  );
}
