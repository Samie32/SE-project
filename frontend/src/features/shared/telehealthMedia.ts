import { useEffect, useState } from "react";
import type { CallState } from "@/core/webrtc";

export interface MediaDeviceOption {
  deviceId: string;
  label: string;
}

export interface MediaDeviceList {
  cameras: MediaDeviceOption[];
  mics: MediaDeviceOption[];
}

export interface PingQuality {
  tone: "good" | "fair" | "poor" | "idle";
  label: string;
  rttText: string;
  bars: 0 | 1 | 2 | 3;
}

function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext;
}

/**
 * Đo mức âm lượng micro theo thời gian thực (0..100) qua Web Audio API.
 * Thuần API trình duyệt, không cần thư viện ngoài và an toàn trên JSDOM.
 */
export function useMicLevel(stream: MediaStream | null, enabled: boolean, rev = 0): number {
  const [level, setLevel] = useState(0);

  useEffect(() => {
    if (!enabled || !stream) {
      setLevel(0);
      return;
    }
    const audioTracks = stream.getAudioTracks?.().filter((t) => t.readyState === "live" && t.enabled) ?? [];
    if (audioTracks.length === 0) {
      setLevel(0);
      return;
    }
    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx) {
      setLevel(0);
      return;
    }

    let timer: ReturnType<typeof setInterval> | undefined;
    let source: MediaStreamAudioSourceNode | null = null;
    let ctx: AudioContext | null = null;
    let closed = false;

    try {
      ctx = new AudioCtx();
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      source = ctx.createMediaStreamSource(stream);
      source.connect(analyser);

      const data = new Uint8Array(analyser.fftSize);
      timer = setInterval(() => {
        if (closed) return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const norm = (data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        // Khuếch đại nhẹ dải RMS giọng nói thông thường (~0.01..0.35) sang thang 0..100 dễ quan sát.
        const scaled = Math.min(100, Math.round(rms * 340));
        setLevel(scaled);
      }, 70);
    } catch {
      setLevel(0);
    }

    return () => {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      try {
        source?.disconnect();
      } catch {
        // Bỏ qua lỗi disconnect trên một số trình duyệt cũ.
      }
      if (ctx) {
        void ctx.close().catch(() => {});
      }
    };
  }, [stream, enabled, rev]);

  return level;
}

/**
 * Phát 2 nốt chuông thử loa dịu nhẹ bằng Web Audio Oscillator (không cần file mp3).
 */
export async function playSpeakerTestTone(): Promise<boolean> {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) return false;
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.22);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.25);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.56);
    gain.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(523.25, now); // C5
    osc.frequency.setValueAtTime(659.25, now + 0.22); // E5
    osc.connect(gain);
    osc.start(now);
    osc.stop(now + 0.58);

    const ref = ctx;
    window.setTimeout(() => {
      void ref.close().catch(() => {});
    }, 680);
    return true;
  } catch {
    if (ctx) void ctx.close().catch(() => {});
    return false;
  }
}

/**
 * Liệt kê danh sách camera và micro hiện có trên thiết bị.
 */
export async function listMediaDevices(): Promise<MediaDeviceList> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return { cameras: [], mics: [] };
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const cameras: MediaDeviceOption[] = [];
    const mics: MediaDeviceOption[] = [];
    for (const d of all) {
      if (!d.deviceId) continue;
      if (d.kind === "videoinput") {
        cameras.push({
          deviceId: d.deviceId,
          label: d.label?.trim() || `Camera ${cameras.length + 1}`,
        });
      } else if (d.kind === "audioinput") {
        mics.push({
          deviceId: d.deviceId,
          label: d.label?.trim() || `Micro ${mics.length + 1}`,
        });
      }
    }
    return { cameras, mics };
  } catch {
    return { cameras: [], mics: [] };
  }
}

/**
 * Phân loại chất lượng kết nối trực quan từ độ trễ RTT (ms) của WebRTC.
 */
export function classifyPing(rttMs: number | null, callState: CallState): PingQuality {
  if (callState === "failed") {
    return { tone: "poor", label: "Mất kết nối", rttText: "—", bars: 0 };
  }
  if (callState === "reconnecting") {
    return {
      tone: "fair",
      label: "Đang nối lại",
      rttText: rttMs != null ? `${rttMs} ms` : "—",
      bars: 1,
    };
  }
  if (callState !== "connected" || rttMs == null) {
    return { tone: "idle", label: "Đang đo", rttText: "—", bars: 0 };
  }
  if (rttMs <= 120) {
    return { tone: "good", label: "Tốt", rttText: `${rttMs} ms`, bars: 3 };
  }
  if (rttMs <= 250) {
    return { tone: "fair", label: "Trung bình", rttText: `${rttMs} ms`, bars: 2 };
  }
  return { tone: "poor", label: "Yếu", rttText: `${rttMs} ms`, bars: 1 };
}

/**
 * Chỉ hiển thị nút lật nhanh cam trước/sau trên điện thoại/máy tính bảng
 * (khi track hỗ trợ cả hai hướng hoặc thiết bị cảm ứng có từ 2 camera trở lên).
 */
export function supportsFrontRearSwitch(
  stream: MediaStream | null,
  cameras: MediaDeviceOption[],
): boolean {
  const track = stream?.getVideoTracks?.()[0];
  const caps = track?.getCapabilities?.() as { facingMode?: string[] } | undefined;
  const facing = caps?.facingMode ?? [];
  if (facing.includes("user") && facing.includes("environment")) {
    return true;
  }
  const isCoarsePointer =
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
  return isCoarsePointer && cameras.length >= 2;
}
