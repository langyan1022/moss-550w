"""Pure NumPy conversational pause smoothing for OmniVoice dry PCM."""

import numpy as np


def smooth_conversational_pauses(pcm, rate, *, warm=False):
    """Tighten unnaturally long interior dead-air pauses on dry PCM before room reverb.

    Preserves natural prosodic hierarchy (periods remain slightly longer than commas)
    and uses cosine overlap-add inside quiet valleys so splices are click-free.
    Never called for poetry ('verse' / 'verse-warm').
    """
    n = len(pcm)
    win = max(1, int(round(rate * 0.01)))
    if n < win * 12:
        return pcm
    n_frames = n // win
    trimmed = pcm[:n_frames * win].reshape(n_frames, win)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1))
    p90 = float(np.percentile(rms, 90))
    if p90 < 0.008:
        return pcm
    sil_thr = max(0.0022, p90 * 0.045)
    voiced = rms > sil_thr
    voiced_idx = np.flatnonzero(voiced)
    if voiced_idx.size < 2:
        return pcm

    # Require >= 3 consecutive voiced frames (30ms) for true speech onset so a tiny pre-breath
    # puff cannot preserve a 200ms dead gap before the first spoken syllable.
    first_v = int(voiced_idx[0])
    for idx_v in voiced_idx:
        k = int(idx_v)
        if k + 2 < n_frames and voiced[k] and voiced[k + 1] and voiced[k + 2]:
            first_v = k
            break
    last_v = int(voiced_idx[-1])
    lead_keep_f = 5 if warm else 4     # 50ms / 40ms dry lead-in before first voiced frame
    trail_keep_f = 7 if warm else 6    # 70ms / 60ms dry decay before room reverb adds tail
    start_sample = max(0, (first_v - lead_keep_f) * win)
    end_sample = min(n, (last_v + 1 + trail_keep_f) * win)

    # Interior pause compression parameters (in frames of 10ms)
    max_pause_f = 18 if warm else 16   # pauses <= 180ms (warm) / 160ms (reply) stay 100% untouched
    ceil_pause_f = 26 if warm else 24  # cap extreme 500-660ms stalls to 260ms / 240ms
    slope = 0.22 if warm else 0.20
    xfade = max(1, int(round(rate * 0.012)))  # 12ms cosine crossfade

    # Collect interior silent runs longer than max_pause_f
    cuts = []
    i = first_v
    while i <= last_v:
        if not voiced[i]:
            j = i
            while j <= last_v and not voiced[j]:
                j += 1
            gap_f = j - i
            if gap_f > max_pause_f:
                keep_f = min(ceil_pause_f, max_pause_f + int(round((gap_f - max_pause_f) * slope)))
                cut_f = gap_f - keep_f
                if cut_f >= 2:
                    left_f = i + keep_f // 2
                    right_f = j - (keep_f - keep_f // 2)
                    l_s = left_f * win
                    r_s = right_f * win
                    if r_s - l_s > xfade * 2:
                        cuts.append((l_s, r_s))
            i = j
        else:
            i += 1

    if not cuts and start_sample == 0 and end_sample == n:
        return pcm

    # Assemble dry waveform with smooth Hann crossfades across trimmed dead-air centers
    fade_in = 0.5 * (1.0 - np.cos(np.pi * np.arange(xfade, dtype=np.float32) / xfade))
    fade_out = 1.0 - fade_in
    pieces = []
    cursor = start_sample
    for l_s, r_s in cuts:
        if l_s < cursor + xfade:
            continue
        pieces.append(pcm[cursor:l_s])
        blend = pcm[l_s:l_s + xfade] * fade_out + pcm[r_s - xfade:r_s] * fade_in
        pieces.append(blend)
        cursor = r_s
    pieces.append(pcm[cursor:end_sample])
    out = np.concatenate(pieces).astype(np.float32, copy=False)

    # Gentle 6ms edge fade on trimmed dry boundaries so zero DC jump enters room reverb
    edge = min(int(round(rate * 0.006)), len(out) // 4)
    if edge > 1:
        ramp = np.linspace(0.0, 1.0, edge, dtype=np.float32)
        if start_sample > 0:
            out[:edge] *= ramp
        if end_sample < n:
            out[-edge:] *= ramp[::-1]
    return out

