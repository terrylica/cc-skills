#import "OutputVolumeControl.h"
#import "CoreAudioDeviceHALHelpers.h"   // FCReadVolume / FCWriteVolume fallbacks
#import <AudioToolbox/AudioHardwareService.h>   // VirtualMainVolume selector (a constant only; no AHS calls)
#include <math.h>

const float FCOutputKeyStep  = 1.0f / 16.0f;
const float FCOutputFineStep = 1.0f / 64.0f;

// Float slack when deciding whether a level already sits on a grid point:
// VirtualMainVolume round-trips 0.375 exactly but 0.07 as 0.0700000003.
static const float kGridSlack = 1e-3f;

float FCSnapOutputLevel(float level, float step, int direction) {
    if (step <= 0.0f || direction == 0) return level;
    if (level < 0.0f) level = 0.0f;
    if (level > 1.0f) level = 1.0f;
    float k = level / step;
    float next = direction > 0 ? (floorf(k + kGridSlack) + 1.0f) * step
                               : (ceilf(k - kGridSlack) - 1.0f) * step;
    if (next < 0.0f) next = 0.0f;
    if (next > 1.0f) next = 1.0f;
    return next;
}

FCOutputOutcome FCPlanOutputAction(float level, int muteState, FCOutputAction action,
                                   float step, FCOutputPlan *plan) {
    FCOutputPlan p = { NO, level, NO, muteState == 1 };
    FCOutputOutcome outcome = FCOutputOutcomeNoChange;
    BOOL muted = (muteState == 1);
    switch (action) {
        case FCOutputActionToggleMute:
            if (muteState < 0) { outcome = FCOutputOutcomeNoMuteControl; break; }
            p.writeMute = YES; p.muted = !muted;
            outcome = FCOutputOutcomeApplied;
            break;
        case FCOutputActionStepUp:
        case FCOutputActionFineUp: {
            if (muted) {
                // Rule 2: + unmutes, at the level the owner left, and does nothing else.
                // Rule 3: a fine raise never builds a level up behind the mute.
                if (action == FCOutputActionStepUp) { p.writeMute = YES; p.muted = NO; outcome = FCOutputOutcomeApplied; }
                break;
            }
            if (level < 0.0f) { outcome = FCOutputOutcomeNoVolumeControl; break; }
            float s = (action == FCOutputActionFineUp) ? FCOutputFineStep : step;
            float next = FCSnapOutputLevel(level, s, +1);
            if (next > level) { p.writeLevel = YES; p.level = next; outcome = FCOutputOutcomeApplied; }
            break;
        }
        case FCOutputActionStepDown:
        case FCOutputActionFineDown: {
            if (level < 0.0f) { outcome = FCOutputOutcomeNoVolumeControl; break; }
            float s = (action == FCOutputActionFineDown) ? FCOutputFineStep : step;
            float next = FCSnapOutputLevel(level, s, -1);
            if (next < level) { p.writeLevel = YES; p.level = next; outcome = FCOutputOutcomeApplied; }
            break;
        }
    }
    if (plan) *plan = p;
    return outcome;
}

#pragma mark HAL

static UInt32 FCOutputChannelCount(AudioObjectID dev) {
    AudioObjectPropertyAddress a = { kAudioDevicePropertyStreamConfiguration,
                                     kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    UInt32 sz = 0;
    if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &sz) != noErr || sz == 0) return 0;
    UInt8 buf[sz];
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, buf) != noErr) return 0;
    const AudioBufferList *abl = (const AudioBufferList *)buf;
    UInt32 ch = 0;
    for (UInt32 i = 0; i < abl->mNumberBuffers; i++) ch += abl->mBuffers[i].mNumberChannels;
    return ch > 32 ? 32 : ch;   // a channel walk, not an allocation: 32 bounds it
}

// Mute value of one output element, or -1 when the element has none. No
// AudioObjectHasProperty gate: on the output scope it has answered NO for a
// readable mute (see FCReadOutputMute), so the read itself is the test.
static int FCReadMuteElement(AudioObjectID dev, UInt32 element) {
    AudioObjectPropertyAddress a = { kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, element };
    UInt32 v = 0, sz = sizeof(v);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &v) != noErr) return -1;
    return v ? 1 : 0;
}

int FCReadOutputMuteState(AudioObjectID dev) {
    if (dev == kAudioObjectUnknown) return -1;
    int main = FCReadMuteElement(dev, kAudioObjectPropertyElementMain);
    if (main >= 0) return main;
    UInt32 n = FCOutputChannelCount(dev);
    int seen = 0, mutedCount = 0;
    for (UInt32 ch = 1; ch <= n; ch++) {
        int m = FCReadMuteElement(dev, ch);
        if (m < 0) continue;
        seen++; mutedCount += m;
    }
    if (seen == 0) return -1;
    return mutedCount == seen ? 1 : 0;
}

static BOOL FCSetIfSettable(AudioObjectID dev, AudioObjectPropertyAddress a, UInt32 size, const void *data) {
    Boolean settable = false;
    if (AudioObjectIsPropertySettable(dev, &a, &settable) != noErr || !settable) return NO;
    return AudioObjectSetPropertyData(dev, &a, 0, NULL, size, data) == noErr;
}

BOOL FCWriteOutputMute(AudioObjectID dev, BOOL muted) {
    if (dev == kAudioObjectUnknown) return NO;
    UInt32 v = muted ? 1 : 0;
    AudioObjectPropertyAddress main = { kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput,
                                        kAudioObjectPropertyElementMain };
    if (FCSetIfSettable(dev, main, sizeof(v), &v)) return YES;
    BOOL ok = NO;
    UInt32 n = FCOutputChannelCount(dev);
    for (UInt32 ch = 1; ch <= n; ch++) {
        AudioObjectPropertyAddress a = { kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput, ch };
        if (FCSetIfSettable(dev, a, sizeof(v), &v)) ok = YES;
    }
    return ok;
}

float FCReadOutputLevel(AudioObjectID dev) {
    if (dev == kAudioObjectUnknown) return -1.0f;
    AudioObjectPropertyAddress a = { kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                                     kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    Float32 v = 0; UInt32 sz = sizeof(v);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &sz, &v) == noErr) return v;
    return FCReadVolume(dev, NO);
}

BOOL FCWriteOutputLevel(AudioObjectID dev, float level) {
    if (dev == kAudioObjectUnknown) return NO;
    Float32 v = level < 0.0f ? 0.0f : (level > 1.0f ? 1.0f : level);
    AudioObjectPropertyAddress a = { kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
                                     kAudioDevicePropertyScopeOutput, kAudioObjectPropertyElementMain };
    if (FCSetIfSettable(dev, a, sizeof(v), &v)) return YES;
    return FCWriteVolume(dev, NO, v);
}

AudioObjectID FCOutputTargetDevice(NSString *overrideName) {
    if (overrideName.length) {
        for (NSNumber *boxed in FCAllDeviceIDs()) {
            AudioObjectID dev = (AudioObjectID)boxed.unsignedIntValue;
            if ([FCAudioDeviceName(dev) isEqualToString:overrideName] && FCDeviceHasChannels(dev, NO)) return dev;
        }
        // Not found: no device, never the default. A test hook that misses its
        // target must not fall through to the owner's speakers.
        return kAudioObjectUnknown;
    }
    return FCDefaultDevice(NO);
}

FCOutputOutcome FCApplyOutputAction(AudioObjectID dev, FCOutputAction action, float step) {
    if (dev == kAudioObjectUnknown) return FCOutputOutcomeNoDevice;
    FCOutputPlan plan;
    FCOutputOutcome outcome = FCPlanOutputAction(FCReadOutputLevel(dev), FCReadOutputMuteState(dev),
                                                 action, step, &plan);
    if (outcome != FCOutputOutcomeApplied) return outcome;
    // A plan writes the level or the mute, never both today; if one ever does,
    // the level goes first so a lower level is in place before sound returns.
    if (plan.writeLevel && !FCWriteOutputLevel(dev, plan.level)) return FCOutputOutcomeWriteFailed;
    if (plan.writeMute && !FCWriteOutputMute(dev, plan.muted)) return FCOutputOutcomeWriteFailed;
    return FCOutputOutcomeApplied;
}

#pragma mark Hit map

FCAudioZoneHit FCAudioZoneHitAt(BOOL isInput, CGFloat x, BOOL topHalf, CGFloat prefixMaxX,
                                CGFloat minusMinX, CGFloat levelMinX, CGFloat levelMaxX, CGFloat plusMinX) {
    if (x >= minusMinX && x < levelMinX) return FCAudioZoneHitStepDown;
    if (x >= plusMinX)                   return FCAudioZoneHitStepUp;
    if (x >= levelMinX && x < levelMaxX) {
        if (!isInput) return FCAudioZoneHitToggleMute;
        return topHalf ? FCAudioZoneHitStepUp : FCAudioZoneHitStepDown;
    }
    if (!isInput && x < prefixMaxX) return FCAudioZoneHitToggleMute;
    return FCAudioZoneHitCycleDevice;
}
