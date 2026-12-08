package io.github.subinha693.russianstudy;

import android.content.Context;
import android.speech.tts.TextToSpeech;
import android.webkit.JavascriptInterface;

import java.util.Locale;

/**
 * 웹 화면에서 window.AndroidTTS.speak("слово", 0.9) 로 러시아어 발음을 들려줍니다.
 * (안드로이드 WebView에는 speechSynthesis가 없어서 기기 TTS 엔진을 직접 씁니다.)
 */
public class TtsBridge implements TextToSpeech.OnInitListener {
    private static final Locale RU = new Locale("ru", "RU");
    private final TextToSpeech tts;
    private volatile int state = 0; // 0: 준비 중, 1: 러시아어 사용 가능, -1: 러시아어 없음/실패
    private String pending;
    private float pendingRate = 0.9f;

    public TtsBridge(Context ctx) {
        tts = new TextToSpeech(ctx.getApplicationContext(), this);
    }

    @Override
    public void onInit(int status) {
        if (status != TextToSpeech.SUCCESS) { state = -1; return; }
        int r = tts.setLanguage(RU);
        state = (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) ? -1 : 1;
        if (state == 1 && pending != null) { say(pending, pendingRate); pending = null; }
    }

    private void say(String text, float rate) {
        tts.setSpeechRate(rate);
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "w");
    }

    @JavascriptInterface
    public void speak(String text, double rate) {
        float r = (float) Math.max(0.3, Math.min(2.0, rate));
        if (state == 1) say(text, r);
        else if (state == 0) { pending = text; pendingRate = r; }
    }

    @JavascriptInterface
    public void stop() { if (state == 1) tts.stop(); }

    /** 1: 사용 가능, 0: 준비 중(모름), -1: 러시아어 음성 없음 */
    @JavascriptInterface
    public int available() { return state; }

    public void shutdown() { tts.shutdown(); }
}
