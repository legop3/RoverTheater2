// The audio visualizer: the live spectrum above a scrolling waterfall, both
// with frequency across on the mel scale from 20 Hz to 20 kHz. FFmpeg's
// showspectrum supplies a mono waterfall (0 to 24 kHz linear, newest row at
// the bottom, gray linear in dB); this draws it on the GPU.

//!HOOK MAIN
//!BIND HOOKED
//!WIDTH 1920
//!HEIGHT 1080
//!DESC audio visualizer

const vec2 R = vec2(1920.0, 1080.0);
// Gray level to dBFS, measured from showspectrum (scale=log, drange=90).
const float GRAY0 = 193.0 / 255.0, PER_DB = 2.83 / 255.0;
const float FLOOR = -72.0, CEIL = 0.0;
// The spectrum takes the top third, the waterfall the rest.
const float SPLIT = 360.0;

// Screen fraction to the waterfall's linear frequency fraction, by mel.
float mel(float f) { return 2595.0 * log(1.0 + f / 700.0) / log(10.0); }
float source(float x) {
    float m = mix(mel(20.0), mel(20000.0), x);
    return 700.0 * (pow(10.0, m / 2595.0) - 1.0) / 24000.0;
}

float level(float u, float age) {
    float g = HOOKED_tex(vec2(u, 1.0 - (age + 0.5) * HOOKED_pt.y)).r;
    return clamp(((g - GRAY0) / PER_DB - FLOOR) / (CEIL - FLOOR), 0.0, 1.0);
}

// The newest rows, averaged over time and neighboring bins.
float live(float u) {
    float s = 0.0;
    for (float a = 0.0; a < 4.0; a += 1.0)
        for (float k = -2.0; k <= 2.0; k += 1.0) s += level(u + k * HOOKED_pt.x, a);
    return s / 20.0;
}

vec3 colormap(float t) {
    vec3 c = mix(vec3(0.0), vec3(0.0, 0.03, 0.3), smoothstep(0.0, 0.25, t));
    c = mix(c, vec3(0.0, 0.32, 1.0), smoothstep(0.2, 0.45, t));
    c = mix(c, vec3(0.0, 0.9, 1.0), smoothstep(0.4, 0.6, t));
    c = mix(c, vec3(0.75, 1.0, 0.2), smoothstep(0.55, 0.72, t));
    c = mix(c, vec3(1.0, 0.62, 0.0), smoothstep(0.68, 0.84, t));
    c = mix(c, vec3(1.0, 0.12, 0.0), smoothstep(0.82, 0.94, t));
    return mix(c, vec3(1.0), smoothstep(0.94, 1.0, t));
}

vec4 hook() {
    vec2 p = HOOKED_pos * R;
    float u = source(HOOKED_pos.x);
    if (p.y >= SPLIT)
        return vec4(colormap(level(u, (p.y - SPLIT) / (R.y - SPLIT) * (HOOKED_size.y - 1.0))), 1.0);
    // The spectrum: a line two pixels wide, colored by its level, filled below.
    float v = live(u), y = SPLIT - v * SPLIT;
    float a = live(source(HOOKED_pos.x - 1.0 / R.x)), b = live(source(HOOKED_pos.x + 1.0 / R.x));
    float slope = (b - a) * SPLIT / 2.0;
    float dist = abs(p.y - y) / sqrt(1.0 + slope * slope);
    vec3 c = colormap(0.45 + 0.55 * v);
    return vec4(c * max(1.0 - smoothstep(1.0, 2.0, dist), p.y > y ? 0.45 : 0.0), 1.0);
}
