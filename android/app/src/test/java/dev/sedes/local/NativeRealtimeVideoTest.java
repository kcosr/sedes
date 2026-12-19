package dev.sedes.local;

import static org.junit.Assert.*;

import dev.sedes.local.NativeRealtimeCamera.Frames;
import dev.sedes.local.NativeRealtimeVideo.Progress;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;
import org.webrtc.RTCStats;
import org.webrtc.RTCStatsReport;

public final class NativeRealtimeVideoTest {
    private static final String VIDEO = "m=video 9 UDP/TLS/RTP/SAVPF 102 103\r\na=mid:video1\r\na=sendonly\r\n" +
        "a=rtpmap:102 H264/90000\r\na=rtpmap:103 rtx/90000\r\n";
    private static final String AUDIO = "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendrecv\r\na=rtpmap:111 opus/48000/2\r\n";

    @Test public void onlyOneSendOnlyOfferAndAnAcceptedMatchingReceiveOnlyAnswerAllowVideo() {
        assertTrue(NativeRealtimeVideo.h264Section(AUDIO + VIDEO, "video1", "sendonly"));
        String answer = VIDEO.replace("sendonly", "recvonly").replace("H264", "h264").replace("\r\n", "\n");
        assertTrue(NativeRealtimeVideo.h264Section(answer + AUDIO, "video1", "recvonly"));
        assertFalse(NativeRealtimeVideo.h264Section(answer, "0", "recvonly"));
        assertFalse(NativeRealtimeVideo.h264Section(answer, "video1", "sendonly"));
        for (String invalid : List.of(AUDIO, VIDEO + VIDEO, VIDEO.replace(" 9 ", " 0 "),
                VIDEO.replace(" 102 103", " 103"), VIDEO.replace("H264", "VP8"),
                VIDEO.replace("sendonly", "inactive"), VIDEO + "a=recvonly\r\n",
                VIDEO + "a=mid:video1\r\n", VIDEO + "a=rid:hi send\r\n", VIDEO + "a=simulcast:send hi\r\n",
                VIDEO.replace("H264", "VP8") + AUDIO + "a=rtpmap:102 H264/90000\r\n"))
            assertFalse(NativeRealtimeVideo.h264Section(invalid, "video1", "sendonly"));
    }

    @Test public void renderedFramesStayPrivateUntilAttachedAndAStoppedAttemptCanNeverResume() {
        List<Integer> preview = new ArrayList<>(), transmitted = new ArrayList<>();
        Frames<Integer> first = new Frames<>(() -> true, preview::add);
        assertTrue(first.deliver(1));
        assertFalse(first.sent());
        assertTrue(first.transmit(transmitted::add));
        assertFalse(first.sent());
        assertTrue(first.deliver(2));
        assertTrue(first.sent());
        first.revoke();
        first.revoke();
        Frames<Integer> replacement = new Frames<>(() -> true, preview::add);
        assertTrue(replacement.deliver(3));
        assertFalse(first.transmit(transmitted::add));
        assertFalse(first.deliver(4));
        assertEquals(List.of(1, 2, 3), preview);
        assertEquals(List.of(2), transmitted);
    }

    @Test public void stopWhileWaitingForAttachmentRejectsLateStartsAndFrames() {
        Frames<Integer> frames = new Frames<>(() -> true, frame -> fail());
        frames.revoke();
        assertFalse(frames.transmit(frame -> fail()));
        assertFalse(frames.deliver(1));
    }

    @Test public void checkTheLeaseAgainAtDeliveryEvenIfItExpiresDuringPreview() {
        long[] now = { 99 };
        Frames<Integer> frames = new Frames<>(() -> now[0] < 100, frame -> now[0]++);
        assertTrue(frames.transmit(frame -> fail()));
        assertFalse(frames.deliver(1));
        assertFalse(frames.sent());
        now[0] = 0; // A different grant cannot revive this attempt.
        assertFalse(frames.deliver(2));
        assertFalse(frames.transmit(frame -> fail()));
    }

    @Test public void losingTheSurfaceOrForegroundDisablesBothPaths() {
        AtomicBoolean visible = new AtomicBoolean(true);
        Frames<Integer> frames = new Frames<>(visible::get, frame -> fail());
        assertTrue(frames.transmit(frame -> fail()));
        visible.set(false);
        assertFalse(frames.deliver(1));
        visible.set(true);
        assertFalse(frames.deliver(2));
    }

    @Test public void requireNewEncodedFramesAndBytesFromTheVideoSenderOnEveryShare() {
        RTCStats audio = new RTCStats(1, "outbound-rtp", "audio", Map.of("kind", "audio", "framesEncoded", 16, "bytesSent", 855));
        RTCStats decoded = new RTCStats(1, "inbound-rtp", "remote", Map.of("kind", "video", "framesEncoded", 9, "bytesSent", 900));
        Progress trackless = Progress.read(new RTCStatsReport(1, Map.of("audio", audio, "remote", decoded)));
        assertEquals(Progress.NONE, trackless);
        RTCStats stream = new RTCStats(2, "outbound-rtp", "video", Map.of("kind", "video",
            "framesEncoded", 8L, "bytesSent", BigInteger.valueOf(601)));
        Progress previous = Progress.read(new RTCStatsReport(2, Map.of("audio", audio, "video", stream)));
        assertTrue(previous.advancedSince(trackless));
        assertFalse(previous.advancedSince(previous));
        assertFalse(new Progress(9, 601).advancedSince(previous));
        assertFalse(new Progress(8, 808).advancedSince(previous));
        assertTrue(new Progress(9, 808).advancedSince(previous));
    }
}
