package dev.sedes.local;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.webrtc.MediaStreamTrack;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.RTCStats;
import org.webrtc.RTCStatsReport;
import org.webrtc.RtpCapabilities;
import org.webrtc.RtpParameters;
import org.webrtc.RtpSender;
import org.webrtc.RtpTransceiver;

/** Negotiation and sender limits for one optional outbound camera. No capture during SDP setup. */
final class NativeRealtimeVideo {
    static final int WIDTH = 1280, HEIGHT = 720, FPS = 5;
    private static final int BITRATE = 600_000;
    private static final Pattern H264 = Pattern.compile("a=rtpmap:(\\d+)\\s+H264/90000", Pattern.CASE_INSENSITIVE);

    private NativeRealtimeVideo() {}

    static RtpTransceiver reserve(PeerConnectionFactory factory, PeerConnection peer) {
        var type = MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO;
        var preferences = new ArrayList<RtpCapabilities.CodecCapability>();
        for (var codec : factory.getRtpSenderCapabilities(type).codecs) {
            if ("H264".equalsIgnoreCase(codec.name)) preferences.add(codec);
        }
        if (preferences.isEmpty()) return null;
        // Without a RID or simulcast layer, libwebrtc creates one encoding. Keep this transceiver:
        // getTransceivers() disposes previously returned Java wrappers, including the sender.
        RtpTransceiver video = peer.addTransceiver(type, new RtpTransceiver.RtpTransceiverInit(
            RtpTransceiver.RtpTransceiverDirection.SEND_ONLY));
        video.setCodecPreferences(preferences);
        return video;
    }

    static boolean accepted(RtpTransceiver video, String answer) {
        return video.getCurrentDirection() == RtpTransceiver.RtpTransceiverDirection.SEND_ONLY &&
            h264Section(answer, video.getMid(), "recvonly");
    }

    /** Check the codec and direction for our MID, never an unrelated rtpmap elsewhere in the SDP. */
    static boolean h264Section(String sdp, String mid, String direction) {
        if (mid == null || mid.isEmpty()) return false;
        boolean inVideo = false, found = false, matchedMid = false, matchedDirection = false, h264 = false;
        Set<String> payloads = new HashSet<>();
        for (String line : sdp.split("[\\r\\n]+")) {
            if (line.startsWith("m=")) {
                String[] fields = line.split("\\s+");
                inVideo = fields[0].equals("m=video");
                if (!inVideo) continue;
                if (found || fields.length < 4 || !fields[1].matches("[1-9]\\d*")) return false;
                found = true;
                for (int i = 3; i < fields.length; i++) payloads.add(fields[i]);
            } else if (inVideo) {
                if (line.startsWith("a=mid:")) {
                    if (matchedMid || !line.equals("a=mid:" + mid)) return false;
                    matchedMid = true;
                } else if (line.equals("a=sendonly") || line.equals("a=recvonly") ||
                        line.equals("a=inactive") || line.equals("a=sendrecv")) {
                    if (matchedDirection || !line.equals("a=" + direction)) return false;
                    matchedDirection = true;
                } else if (line.startsWith("a=simulcast:") || line.startsWith("a=rid:")) return false;
                else {
                    Matcher codec = H264.matcher(line);
                    if (codec.matches() && payloads.contains(codec.group(1))) h264 = true;
                }
            }
        }
        return matchedMid && matchedDirection && h264;
    }

    /** Apply limits before enabling frame delivery. Fail closed if the platform rejects them. */
    static boolean limit(RtpSender sender) {
        RtpParameters parameters = sender.getParameters();
        if (parameters.encodings.size() != 1) return false;
        RtpParameters.Encoding encoding = parameters.encodings.get(0);
        encoding.maxBitrateBps = BITRATE;
        encoding.maxFramerate = FPS;
        encoding.bitratePriority = 0.5; // Give the audio stream priority under congestion.
        return sender.setParameters(parameters);
    }

    /** Sender-scoped stats may be empty while trackless, or retain counters from a previous share. */
    record Progress(long frames, long bytes) {
        static final Progress NONE = new Progress(0, 0);

        static Progress read(RTCStatsReport report) {
            for (RTCStats stat : report.getStatsMap().values()) {
                Map<String, Object> fields = stat.getMembers();
                if (!"outbound-rtp".equals(stat.getType()) || !"video".equals(fields.get("kind"))) continue;
                if (fields.get("framesEncoded") instanceof Number frames && fields.get("bytesSent") instanceof Number bytes)
                    return new Progress(frames.longValue(), bytes.longValue());
            }
            return NONE;
        }

        boolean advancedSince(Progress previous) { return frames > previous.frames && bytes > previous.bytes; }
    }
}
