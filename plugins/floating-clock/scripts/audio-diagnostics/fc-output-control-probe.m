// Live check of the OUT zone's write path (2026-11-29): drives
// FCApplyOutputAction, the function a click on OUT calls, against a device
// nobody listens to, and checks each step against the volume keys' rules.
// It links the app's own OutputVolumeControl.m, so this is the click's code
// path from the owner's method down, with only the device swapped.
//
//   clang -framework CoreAudio -framework Foundation -fobjc-arc -ISources \
//         -o /tmp/fc-output-control-probe scripts/audio-diagnostics/fc-output-control-probe.m \
//         Sources/core/OutputVolumeControl.m Sources/core/CoreAudioDeviceHALHelpers.m
//   /tmp/fc-output-control-probe "BlackHole 2ch"            # the full sequence, then restore
//   /tmp/fc-output-control-probe "BlackHole 2ch" toggle     # ONE action (toggle|up|down), no restore:
//                                                          # for screenshots of a clock launched with
//                                                          # -AudioBarOutputDeviceOverride "BlackHole 2ch"
//
// Refuses the default output, the default system (alert) output, the default
// input, and any device something is currently playing or recording through,
// so it can't silence or raise anything anyone hears. Puts the device's mute
// and level back the way it found them, and exits non-zero on any mismatch.
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import "core/OutputVolumeControl.h"
#import "core/CoreAudioDeviceHALHelpers.h"
#include <math.h>

static AudioObjectID systemDevice(AudioObjectPropertySelector sel) {
    AudioObjectPropertyAddress a = { sel, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    AudioObjectID dev = 0; UInt32 sz = sizeof(dev);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &sz, &dev);
    return dev;
}

static BOOL runningSomewhere(AudioObjectID dev) {
    AudioObjectPropertyAddress a = { kAudioDevicePropertyDeviceIsRunningSomewhere,
                                     kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain };
    UInt32 v = 1, sz = sizeof(v);   // unreadable counts as running: refuse
    AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &v);
    return v != 0;
}

static int fails = 0;

static void expect(AudioObjectID dev, const char *what, FCOutputAction action, FCOutputOutcome wantOutcome,
                   float wantLevel, int wantMute) {
    FCOutputOutcome o = FCApplyOutputAction(dev, action, FCOutputKeyStep);
    usleep(100000);   // the HAL applies property writes asynchronously
    float level = FCReadOutputLevel(dev);
    int mute = FCReadOutputMuteState(dev);
    BOOL ok = (o == wantOutcome) && fabsf(level - wantLevel) < 1e-3f && mute == wantMute;
    if (!ok) fails++;
    printf("%-4s %-34s outcome %ld  level %.4f  muted %d   (want outcome %ld level %.4f muted %d)\n",
           ok ? "ok" : "FAIL", what, (long)o, level, mute, (long)wantOutcome, wantLevel, wantMute);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2 && argc != 3) {
            fprintf(stderr, "usage: %s \"<output device name>\" [toggle|up|down]\n", argv[0]); return 2;
        }
        NSString *name = @(argv[1]);
        AudioObjectID dev = FCOutputTargetDevice(name);
        if (dev == kAudioObjectUnknown) { fprintf(stderr, "no output device named %s\n", argv[1]); return 2; }
        if (dev == systemDevice(kAudioHardwarePropertyDefaultOutputDevice) ||
            dev == systemDevice(kAudioHardwarePropertyDefaultSystemOutputDevice) ||
            dev == systemDevice(kAudioHardwarePropertyDefaultInputDevice)) {
            fprintf(stderr, "refusing: %s is a default device, someone may be listening\n", argv[1]); return 3;
        }
        if (runningSomewhere(dev)) { fprintf(stderr, "refusing: %s is in use by a process\n", argv[1]); return 3; }

        if (argc == 3) {
            NSString *verb = @(argv[2]);
            FCOutputAction a = [verb isEqualToString:@"up"]   ? FCOutputActionStepUp
                             : [verb isEqualToString:@"down"] ? FCOutputActionStepDown
                                                              : FCOutputActionToggleMute;
            FCOutputOutcome o = FCApplyOutputAction(dev, a, FCOutputKeyStep);
            usleep(100000);
            printf("%s -> outcome %ld, level %.4f muted %d\n", argv[2], (long)o,
                   FCReadOutputLevel(dev), FCReadOutputMuteState(dev));
            return o == FCOutputOutcomeApplied ? 0 : 1;
        }

        const float level0 = FCReadOutputLevel(dev);
        const int mute0 = FCReadOutputMuteState(dev);
        printf("device %u \"%s\": start level %.4f muted %d\n", dev, argv[1], level0, mute0);
        if (level0 < 0.0f || mute0 < 0) { fprintf(stderr, "needs a device with mute and volume controls\n"); return 2; }

        // Start from a known state: unmuted at 0.375 (the owner's 38 on 2026-11-29, so the sequence
        // mirrors the real case) — on this unused device only.
        FCWriteOutputMute(dev, NO);
        FCWriteOutputLevel(dev, 0.375f);
        usleep(100000);

        expect(dev, "click OUT: mute",                FCOutputActionToggleMute, FCOutputOutcomeApplied, 0.375f,  1);
        expect(dev, "scroll up while muted: nothing", FCOutputActionFineUp,     FCOutputOutcomeNoChange, 0.375f, 1);
        expect(dev, "- while muted: lower, stay muted", FCOutputActionStepDown, FCOutputOutcomeApplied, 0.3125f, 1);
        expect(dev, "+ while muted: unmute only",     FCOutputActionStepUp,     FCOutputOutcomeApplied, 0.3125f, 0);
        expect(dev, "+ : one key step up",            FCOutputActionStepUp,     FCOutputOutcomeApplied, 0.375f,  0);
        expect(dev, "- : one key step down",          FCOutputActionStepDown,   FCOutputOutcomeApplied, 0.3125f, 0);
        expect(dev, "scroll down: 1/64 down",         FCOutputActionFineDown,   FCOutputOutcomeApplied, 0.296875f, 0);
        expect(dev, "click OUT: mute again",          FCOutputActionToggleMute, FCOutputOutcomeApplied, 0.296875f, 1);
        expect(dev, "click OUT: unmute",              FCOutputActionToggleMute, FCOutputOutcomeApplied, 0.296875f, 0);

        // Off-grid start (what a 5% step or another app leaves behind) lands on the grid.
        FCWriteOutputLevel(dev, 0.06f);
        usleep(100000);
        expect(dev, "+ from 0.06 lands on 1/16",      FCOutputActionStepUp,     FCOutputOutcomeApplied, 0.0625f, 0);

        FCWriteOutputLevel(dev, level0);
        FCWriteOutputMute(dev, mute0 == 1);
        usleep(100000);
        float level1 = FCReadOutputLevel(dev);
        int mute1 = FCReadOutputMuteState(dev);
        BOOL restored = fabsf(level1 - level0) < 1e-3f && mute1 == mute0;
        if (!restored) fails++;
        printf("restored: level %.4f muted %d (%s)\n", level1, mute1, restored ? "matches start" : "MISMATCH");
        printf("%s\n", fails ? "FAILED" : "all steps match the volume-key rules");
        return fails ? 1 : 0;
    }
}
