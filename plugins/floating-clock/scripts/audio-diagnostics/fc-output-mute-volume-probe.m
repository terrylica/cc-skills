// Diagnostic, READ-ONLY: what the HAL says about an output device's mute and
// level, element by element (main, channel 1, channel 2), next to the
// VirtualMainVolume the volume keys move. Written 2026-11-29 for the "OUT mute
// cannot be toggled from the clock" report (docs/overlay-indicators.md
// § Output mute and level). It never writes: the owner's output is not a test
// rig. To exercise the write path, use fc-output-control-probe.m against a
// device nobody listens to.
//
//   clang -framework CoreAudio -framework AudioToolbox -framework Foundation -fobjc-arc \
//         -o /tmp/fc-output-mute-volume-probe scripts/audio-diagnostics/fc-output-mute-volume-probe.m
//   /tmp/fc-output-mute-volume-probe                       # the default output
//   /tmp/fc-output-mute-volume-probe "BlackHole 2ch"       # any device, by exact name
//   osascript -e 'get volume settings'                     # what AppleScript sees, for comparison
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <AudioToolbox/AudioHardwareService.h>

static AudioObjectID defaultOutput(void) {
    AudioObjectPropertyAddress a = { kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    AudioObjectID dev = 0; UInt32 sz = sizeof(dev);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &sz, &dev);
    return dev;
}

static NSString *devName(AudioObjectID dev) {
    AudioObjectPropertyAddress a = { kAudioObjectPropertyName,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    CFStringRef cf = NULL; UInt32 sz = sizeof(cf);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &cf) != noErr || !cf) return @"(?)";
    return (__bridge_transfer NSString *)cf;
}

static NSString *fourcc(UInt32 v) {
    char c[5] = { (char)(v >> 24), (char)(v >> 16), (char)(v >> 8), (char)v, 0 };
    for (int i = 0; i < 4; i++) if (c[i] < 32 || c[i] > 126) return [NSString stringWithFormat:@"%u", v];
    return [NSString stringWithUTF8String:c];
}

static NSString *dataSourceName(AudioObjectID dev, UInt32 src) {
    CFStringRef cf = NULL;
    AudioValueTranslation t = { &src, sizeof(src), &cf, sizeof(cf) };
    AudioObjectPropertyAddress a = { kAudioDevicePropertyDataSourceNameForIDCFString,
        kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 sz = sizeof(t);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &t) != noErr || !cf) return @"(?)";
    return (__bridge_transfer NSString *)cf;
}

// One line per (selector, element): has / settable / value or the error.
static void dumpProp(AudioObjectID dev, AudioObjectPropertySelector sel, UInt32 elem, BOOL isFloat) {
    AudioObjectPropertyAddress a = { sel, kAudioDevicePropertyScopeOutput, elem };
    Boolean has = AudioObjectHasProperty(dev, &a);
    Boolean settable = false;
    OSStatus se = AudioObjectIsPropertySettable(dev, &a, &settable);
    UInt32 raw = 0; Float32 f = 0; UInt32 sz = 4;
    OSStatus ge = AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, isFloat ? (void *)&f : (void *)&raw);
    NSString *val = ge == noErr ? (isFloat ? [NSString stringWithFormat:@"%.4f", f] : [NSString stringWithFormat:@"%u", raw])
                                : [NSString stringWithFormat:@"err %@", fourcc((UInt32)ge)];
    printf("  %-5s elem %u  has=%d settable=%d(st %s)  value=%s\n", fourcc(sel).UTF8String, elem, has, settable,
           fourcc((UInt32)se).UTF8String, val.UTF8String);
}

static void show(AudioObjectID dev) {
    printf("%s: id %u \"%s\"\n", dev == defaultOutput() ? "default output" : "device", dev, devName(dev).UTF8String);
    AudioObjectPropertyAddress tt = { kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 t = 0, sz = sizeof(t);
    AudioObjectGetPropertyData(dev, &tt, 0, NULL, &sz, &t);
    printf("  transport %s\n", fourcc(t).UTF8String);
    AudioObjectPropertyAddress ds = { kAudioDevicePropertyDataSource,
        kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 src = 0; sz = sizeof(src);
    if (AudioObjectGetPropertyData(dev, &ds, 0, NULL, &sz, &src) == noErr)
        printf("  data source %s \"%s\"\n", fourcc(src).UTF8String, dataSourceName(dev, src).UTF8String);
    for (UInt32 e = 0; e <= 2; e++) dumpProp(dev, kAudioDevicePropertyMute, e, NO);
    for (UInt32 e = 0; e <= 2; e++) dumpProp(dev, kAudioDevicePropertyVolumeScalar, e, YES);
    dumpProp(dev, kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioObjectPropertyElementMain, YES);
    dumpProp(dev, kAudioHardwareServiceDeviceProperty_VirtualMainBalance, kAudioObjectPropertyElementMain, YES);
}

static AudioObjectID deviceNamed(NSString *name) {
    AudioObjectPropertyAddress a = { kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 sz = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &sz) != noErr) return 0;
    UInt32 n = sz / sizeof(AudioObjectID);
    AudioObjectID ids[n];
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &sz, ids) != noErr) return 0;
    for (UInt32 i = 0; i < sz / sizeof(AudioObjectID); i++)
        if ([devName(ids[i]) isEqualToString:name]) return ids[i];
    return 0;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        AudioObjectID dev = argc > 1 ? deviceNamed(@(argv[1])) : defaultOutput();
        if (!dev) { fprintf(stderr, "no device named %s\n", argv[1]); return 2; }
        show(dev);
        return 0;
    }
}
