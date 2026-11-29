// Output mute and level control for the audio bar's OUT zone (2026-11-29).
//
// The OUT zone could show the system mute but not clear it: its −/+ wrote a
// HAL volume, which leaves the mute flag set, and it had no mute control at
// all. This module is the one place that decides what a click on OUT does and
// writes it, the way the volume keys do:
//
//   - The level is kAudioHardwareServiceDeviceProperty_VirtualMainVolume, the
//     property the volume keys and the Sound settings slider move. It drives
//     a main volume control where the device has one, and otherwise the
//     preferred channels with their balance kept.
//   - Mute is kAudioDevicePropertyMute on the output scope, main element where
//     the device has one, else every channel element (eqMac's rule).
//   - Steps snap to a grid of the step size, 1/16 by default like the keys.
//
// Safety rules, which FCPlanOutputAction encodes and the unit tests lock:
//   1. Nothing here raises the level on its own. Only a + click raises it,
//      by one step.
//   2. Only a click unmutes: the mute toggle, or + on a muted output. + on a
//      muted output ONLY unmutes, at the level the owner left, so a single
//      click never makes sound both appear and get louder.
//   3. While muted, the fine (scroll) raise does nothing, so an inertial
//      scroll can't quietly build up a loud level behind the mute.
//      Lowering always works and never unmutes.
//
// Everything that touches the HAL takes the device as a parameter. The bar
// passes the default output; the probe in scripts/audio-diagnostics passes a
// device nobody listens to. HAL calls block on coreaudiod, so call
// FCApplyOutputAction on the audio bar's HAL queue, never on the main thread.
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, FCOutputAction) {
    FCOutputActionToggleMute = 0,
    FCOutputActionStepUp,      // + click: unmutes a muted output, else one step up
    FCOutputActionStepDown,    // − click: one step down, mute untouched
    FCOutputActionFineUp,      // scroll up: one fine step; nothing while muted
    FCOutputActionFineDown,    // scroll down: one fine step, mute untouched
};

// What an action should write: the new level and/or the new mute flag.
typedef struct {
    BOOL  writeLevel;
    float level;
    BOOL  writeMute;
    BOOL  muted;
} FCOutputPlan;

typedef NS_ENUM(NSInteger, FCOutputOutcome) {
    FCOutputOutcomeApplied = 0,
    FCOutputOutcomeNoChange,          // already at the end of the range, or a fine raise while muted
    FCOutputOutcomeNoMuteControl,     // the device has no mute control (some HDMI/DisplayPort sinks)
    FCOutputOutcomeNoVolumeControl,   // the device has no volume control
    FCOutputOutcomeWriteFailed,
    FCOutputOutcomeNoDevice,
};

// Default step of − and +: 1/16, the volume keys' step. Fine step (scroll):
// 1/64, the keys' step with ⌥⇧ held.
extern const float FCOutputKeyStep;
extern const float FCOutputFineStep;

// Next level on a grid of `step`: direction > 0 goes to the next grid point
// strictly above `level`, < 0 to the next strictly below, clamped to 0..1.
// An off-grid level lands on the nearest grid point in that direction, so one
// click never moves more than one step.
float FCSnapOutputLevel(float level, float step, int direction);

// Pure decision. `level` < 0: no volume control. `muteState` -1: no mute
// control, 0 unmuted, 1 muted. Fills *plan and returns the outcome it implies
// (Applied when there is something to write).
FCOutputOutcome FCPlanOutputAction(float level, int muteState, FCOutputAction action,
                                   float step, FCOutputPlan *plan);

// HAL: -1 when the device has no output mute control, else 0 or 1. Main
// element first; else muted only when every channel element is muted.
int FCReadOutputMuteState(AudioObjectID dev);
// HAL: YES when at least one element took the write.
BOOL FCWriteOutputMute(AudioObjectID dev, BOOL muted);
// HAL: VirtualMainVolume 0..1, falling back to the volume-scalar reader; -1
// when the device has no volume control.
float FCReadOutputLevel(AudioObjectID dev);
// HAL: VirtualMainVolume when settable, else the volume-scalar writer.
BOOL FCWriteOutputLevel(AudioObjectID dev, float level);

// The device the OUT zone shows and writes: the output device named
// `overrideName` when one exists (the AudioBarOutputDeviceOverride test hook,
// docs/overlay-indicators.md), kAudioObjectUnknown when that name matches no
// output device (never the default: a missed test target must not fall through
// to the owner's speakers), and the default output when no override is set.
// Blocking HAL read.
AudioObjectID FCOutputTargetDevice(NSString *_Nullable overrideName);

// Read, plan, write, on `dev`. Blocking; never on the main thread.
FCOutputOutcome FCApplyOutputAction(AudioObjectID dev, FCOutputAction action, float step);

// Where a click in a zone lands. x is in zone coordinates; the bounds are the
// label frames FCAudioZoneView lays out. For the OUT zone the prefix ("OUT")
// and the level number toggle mute; for IN they keep their old meaning (the
// prefix is part of the device name, the number's top half steps up).
typedef NS_ENUM(NSInteger, FCAudioZoneHit) {
    FCAudioZoneHitCycleDevice = 0,
    FCAudioZoneHitToggleMute,
    FCAudioZoneHitStepDown,
    FCAudioZoneHitStepUp,
};
FCAudioZoneHit FCAudioZoneHitAt(BOOL isInput, CGFloat x, BOOL topHalf, CGFloat prefixMaxX,
                                CGFloat minusMinX, CGFloat levelMinX, CGFloat levelMaxX, CGFloat plusMinX);

NS_ASSUME_NONNULL_END
