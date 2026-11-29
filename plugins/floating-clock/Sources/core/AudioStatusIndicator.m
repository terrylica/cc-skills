#import "AudioStatusIndicator.h"
#import "ClockVisibilityToggle.h"   // FCClockUserHidden(): whole-clock hide (2026-10-10)
#import "AudioDeviceSelectionMenuController.h"  // pull-out menus (2026-06-11)
#import "AudioBarZoneView.h"                    // zone halves (2026-06-12 split)
#import "CoreAudioDeviceHALHelpers.h"           // HAL reads/writes (2026-06-12 split)
#import "AudioHALSnapshotReader.h"              // HAL off the main thread (2026-10-21, #37)
#import "ClockChildWindowAttachment.h"          // drag-welding (2026-06-12)
#import "OverlayPanelFactory.h"                 // shared overlay construction (DRY 2026-06-12)
#import "OverlayStack.h"                // registered rails below this one (2026-10-15)
#import "OverlayStackingPositioner.h"           // shared stacking geometry (DRY 2026-06-12)
#import "OverlayWidthConsensus.h"               // shared stack width (2026-09-06)
#import "MicMuteIndicator.h"   // -isShowing feeds the IN zone's red mute state
#import <CoreAudio/CoreAudio.h>

// Bar geometry — matches the mic-mute / VPN bars so the stack reads as one
// coherent column of 20pt rails above the clock.
static const CGFloat kAudioBarHeight = 20.0;
static const CGFloat kAudioBarGap    = 3.0;

// Everything in a zone that is NOT the name label: left pad + 2pt name→glyph
// gap + the −/level/+ control cells + right pad. MUST equal the chrome
// FCAudioZoneView -layout reserves (kPadX 6 + nameW + 2 + kGlyphW 14 +
// kLevelW 30 + kGlyphW 14 + kPadX 6), so a zone of (name width + kZoneChromeW)
// shows the name in full. 6 + 2 + 14 + 30 + 14 + 6 = 72. The per-cell
// constants themselves live in FCAudioZoneView (the only place that lays them
// out); this file needs only their sum.
static const CGFloat kZoneChromeW = 72.0;
// Floor per zone so a short name (or "(no device)") next to a long one never
// looks cramped; the bar-width floor (clock width) handles the both-short case.
static const CGFloat kMinZoneW = 92.0;
// A HAL read still running after this long means coreaudiod (or one device's IO context) is stuck.
// The bar says so instead of showing a stale device as if it were current.
static const CFTimeInterval kHALReadOverdueSecs = 5.0;

#pragma mark - Indicator

@implementation FCAudioStatusIndicator {
    __weak NSPanel  *_clock;
    NSPanel         *_bar;
    FCAudioZoneView *_inZone;
    FCAudioZoneView *_outZone;
    NSView          *_divider;
    // Render caching lives inside each FCAudioZoneView (2026-06-11 extras
    // refactor) — the indicator just feeds fresh HAL values once per tick.

    // Pull-out menu support (2026-06-11). One controller for both zones;
    // transient ⏳/✗ status per scope ([0]=input, [1]=output) rendered in
    // place of the device name while a Bluetooth connect is in flight.
    FCAudioDeviceSelectionMenuController *_menuController;
    NSString       *_transientText[2];
    CFAbsoluteTime  _transientUntil[2];

    // Content-width sizing (2026-06-14). Each refresh stashes the width each
    // zone needs to show its prefix+name in full; syncPosition turns those
    // into the bar width and the asymmetric zone split. _lastInW/_lastBarW
    // cache the applied layout so the steady-state 1Hz tick re-flows nothing.
    CGFloat _inZoneNeed;
    CGFloat _outZoneNeed;
    CGFloat _lastInW;
    CGFloat _lastBarW;

    // HAL state (2026-10-21, cc-skills#37). The main thread never queries the HAL: it renders
    // _snapshot, and _hal refreshes it on a private queue. nil until the first read lands.
    FCAudioHALReader   *_hal;
    FCAudioHALSnapshot *_snapshot;

    // AudioBarOutputDeviceOverride (2026-11-29): a test hook, read once at launch, that pins the OUT
    // zone to a named output device nobody listens to, so the mute and level controls can be shown
    // working without touching the owner's speakers. Meant for the launch-argument domain only
    // (`open -n FloatingClock.app --args -AudioBarOutputDeviceOverride "BlackHole 2ch"`). nil = off.
    NSString *_outputOverride;
}

- (instancetype)initWithClockPanel:(NSPanel *)clockPanel {
    if ((self = [super init])) {
        _clock = clockPanel;
        _lastInW = _lastBarW = -1.0;   // force the first zone layout to apply
        NSString *override = [[NSUserDefaults standardUserDefaults] stringForKey:@"AudioBarOutputDeviceOverride"];
        _outputOverride = override.length ? [override copy] : nil;
        NSString *outputOverride = _outputOverride;   // the read block must not capture self
        __weak typeof(self) weakSelf = self;
        _hal = [[FCAudioHALReader alloc]
            initWithLabel:@"com.cc-skills.floating-clock.audio-hal"
                readBlock:^FCAudioHALSnapshot *{
                    return [FCAudioHALSnapshot readFromHALWithOutputDeviceOverride:outputOverride];
                }
             deliverBlock:^(FCAudioHALSnapshot *snapshot) {
                 typeof(self) self_ = weakSelf;
                 if (!self_) return;
                 self_->_snapshot = snapshot;
                 [self_ render];
             }];
        [self buildBar];
        // Re-sync when any peer overlay changes the stack's agreed width.
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(syncPosition)
                                                     name:FCOverlayWidthConsensusDidChangeNotification
                                                   object:nil];
        [self refresh];
    }
    return self;
}

- (void)dealloc {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (BOOL)enabled {
    return [[NSUserDefaults standardUserDefaults] boolForKey:@"AudioBarEnabled"];
}

- (BOOL)isShowing { return [self enabled]; }

#pragma mark Bar window

- (void)buildBar {
    NSRect r = NSMakeRect(0, 0, 320, kAudioBarHeight);
    // ignoresMouse:NO — this overlay carries interactive controls.
    _bar = FCCreateOverlayPanel(_clock, r.size, NO);

    NSView *bg = [[NSView alloc] initWithFrame:r];
    bg.wantsLayer            = YES;
    bg.layer.cornerRadius    = 7.0;
    bg.layer.masksToBounds   = YES;
    // 2026-06-11 contrast fix (research-converged "dual-layer" treatment used
    // by macOS HUDs / launcher panels): the pill must read on BOTH light and
    // pure-black backgrounds with zero per-frame sampling.
    //   1. Hairline white border — defines the edge on black (the NSPanel
    //      shadow is invisible there); near-invisible on light backgrounds
    //      where the dark fill already contrasts.
    //   2. Elevated surface — Material-style dark-elevation lift from
    //      0.11 → 0.16 gray so the fill itself separates from #000.
    //   3. NSPanel hasShadow (outer shadow) keeps doing the work on light.
    bg.layer.backgroundColor = [[NSColor colorWithSRGBRed:0.16 green:0.16 blue:0.18 alpha:0.95] CGColor];
    bg.layer.borderWidth     = 1.0;
    bg.layer.borderColor     = [[NSColor colorWithWhite:1.0 alpha:0.22] CGColor];
    bg.autoresizingMask      = NSViewWidthSizable | NSViewHeightSizable;
    _bar.contentView         = bg;

    _inZone  = [[FCAudioZoneView alloc] initWithFrame:NSZeroRect isInput:YES  owner:self];
    _outZone = [[FCAudioZoneView alloc] initWithFrame:NSZeroRect isInput:NO owner:self];
    _divider = [[NSView alloc] initWithFrame:NSZeroRect];
    _divider.wantsLayer = YES;
    _divider.layer.backgroundColor = [[NSColor colorWithWhite:1.0 alpha:0.16] CGColor];
    [bg addSubview:_inZone];
    [bg addSubview:_outZone];
    [bg addSubview:_divider];

    [_bar orderOut:nil];   // shown on first refresh when enabled
}

// Width a zone needs to show its prefix+name in full: the rendered composite
// measured at the SAME fonts FCAudioZoneView -renderDevice: uses, plus the
// fixed control chrome, floored at kMinZoneW. Strikethrough (muted) doesn't
// change advance, so only the prefix glyph matters ("IN⊘ "/"OUT⊘ " when muted
// vs "IN "/"OUT ") — measured with the SAME muted state the zone will render so
// the widened bar always fits the ⊘.
- (CGFloat)zoneWidthForName:(NSString *)name isInput:(BOOL)isInput muted:(BOOL)muted {
    NSString *prefix = isInput ? (muted ? @"IN⊘ " : @"IN ") : (muted ? @"OUT⊘ " : @"OUT ");
    NSMutableAttributedString *s = [[NSMutableAttributedString alloc] init];
    [s appendAttributedString:[[NSAttributedString alloc] initWithString:prefix
        attributes:@{ NSFontAttributeName: [NSFont monospacedSystemFontOfSize:10 weight:NSFontWeightHeavy] }]];
    [s appendAttributedString:[[NSAttributedString alloc] initWithString:(name ?: @"")
        attributes:@{ NSFontAttributeName: [NSFont monospacedSystemFontOfSize:10 weight:NSFontWeightMedium] }]];
    // +3 absorbs sub-pixel rounding (the label's own nameW subtracts 2) so the
    // last glyph never clips into an ellipsis.
    CGFloat w = ceil(s.size.width) + 3.0 + kZoneChromeW;
    return w < kMinZoneW ? kMinZoneW : w;
}

// Lay the two zones into a bar of width `w` using the stashed per-zone needs.
//   · bar ≥ content → split the slack evenly (names left-align, trailing pad).
//   · bar < content (capped at screen width) → shrink proportionally; the
//     name labels truncate as a last resort.
// Caches the applied split so the 1Hz tick re-flows nothing at steady state.
- (CGFloat)inputZoneWidth { return _lastInW; }

- (void)layoutZonesInBarWidth:(CGFloat)w {
    CGFloat avail = w - 1.0;                       // minus the 1pt divider
    CGFloat need  = _inZoneNeed + _outZoneNeed;
    CGFloat inW;
    if (need <= 0.0) {
        inW = floor(avail / 2.0);
    } else if (avail >= need) {
        inW = _inZoneNeed + (avail - need) / 2.0;  // even slack split
    } else {
        inW = round(_inZoneNeed / need * avail);   // proportional shrink
    }
    inW = floor(inW);
    if (inW < 1.0)          inW = 1.0;
    if (inW > avail - 1.0)  inW = avail - 1.0;
    CGFloat outW = avail - inW;

    if (fabs(inW - _lastInW) < 0.5 && fabs(w - _lastBarW) < 0.5) return;  // unchanged
    _lastInW  = inW;
    _lastBarW = w;

    _inZone.frame  = NSMakeRect(0, 0, inW, kAudioBarHeight);
    _divider.frame = NSMakeRect(inW, 3, 1, kAudioBarHeight - 6);
    _outZone.frame = NSMakeRect(inW + 1, 0, outW, kAudioBarHeight);
    _inZone.needsLayout  = YES;
    _outZone.needsLayout = YES;
}

#pragma mark Refresh (1Hz tick driver)

// 1 Hz tick: ask for a fresh snapshot (answered asynchronously) and render the current one now.
- (void)refresh {
    if (![self enabled] || FCClockUserHidden()) {
        FCHideOverlay(_bar);   // detach-then-hide ceremony (welding contract)
        return;
    }
    [_hal requestRead];
    [self render];
}

// Draw the bar from _snapshot. No HAL access: this runs on the main thread.
- (void)render {
    if (![self enabled] || FCClockUserHidden()) return;
    FCAudioHALSnapshot *snap = _snapshot;
    float inVol  = snap ? snap.inVolume  : -1.0f;
    float outVol = snap ? snap.outVolume : -1.0f;
    // Mute = software mute flag on the current default input OR the mic
    // indicator's banner state (which adds a mic's inline analog mute button —
    // invisible to CoreAudio — via its silence meter).
    BOOL inMuted = snap.inMuted
                || (self.micIndicator && [self.micIndicator isShowing]);
    // Output (playback) mute is a pure property read on the default output —
    // no analog-button/silence-meter path exists for outputs, so unlike the IN
    // zone there is nothing to OR in (the output mute flag IS the whole signal).
    BOOL outMuted = snap.outMuted;

    // Transient ⏳/✗ status (BT connect in flight) overrides the device name; an overdue HAL read
    // overrides both, so a stuck coreaudiod reads as stuck rather than as the last known device.
    BOOL overdue = [_hal secondsInFlight] > kHALReadOverdueSecs;
    NSString *fallback = snap ? @"(no device)" : @"…";
    NSString *inName  = overdue ? @"⌛ CoreAudio not responding"
                      : ([self transientForInput:YES] ?: (snap.inName  ?: fallback));
    NSString *outName = overdue ? @"⌛ CoreAudio not responding"
                      : ([self transientForInput:NO]  ?: (snap.outName ?: fallback));

    [_inZone  renderDevice:inName
              levelPercent:(inVol  < 0.0f ? -1 : (NSInteger)lroundf(inVol  * 100.0f))
                     muted:inMuted];
    [_outZone renderDevice:outName
              levelPercent:(outVol < 0.0f ? -1 : (NSInteger)lroundf(outVol * 100.0f))
                     muted:outMuted];

    // Stash the width each zone needs so the (possibly wider) bar fits both
    // full names — consumed by syncPosition. Device names change rarely, so
    // this measurement is effectively idle most ticks.
    _inZoneNeed  = [self zoneWidthForName:inName  isInput:YES muted:inMuted];
    _outZoneNeed = [self zoneWidthForName:outName isInput:NO  muted:outMuted];

    // Publish before positioning, so peers see this bar's need in the same tick.
    [[FCOverlayWidthConsensus shared] setNeed:(_inZoneNeed + 1.0 + _outZoneNeed)
                                   forOverlay:NSStringFromClass(self.class)];
    [self syncPosition];
}

#pragma mark Positioning

- (void)syncPosition {
    if (!_clock || ![self enabled] || FCClockUserHidden()) return;
    NSRect c    = _clock.frame;
    NSScreen *s = _clock.screen ?: [NSScreen mainScreen];
    NSRect vf   = s ? s.visibleFrame : c;

    // Bottom of the stack: stackOffset 0 (geometry SSoT: OverlayStackingPositioner).
    // Bar widens past the clock when a device name needs it (centered, capped
    // at screen width); never narrower than the clock.
    // Take the STACK's agreed width rather than this bar's own, so every rail
    // shares one left and right edge even when a peer is the widest. The need
    // itself is published from -refresh, NOT here: publishing inside the
    // positioning path would post the change notification that calls straight
    // back into this method. See OverlayWidthConsensus.h.
    CGFloat agreed = [[FCOverlayWidthConsensus shared] widthForClockWidth:NSWidth(c)];
    // Registered rails below (the level-meter strip) push the bar up (OverlayStack.h).
    NSRect f = FCComputeOverlayFrameWithWidth(c, vf, kAudioBarHeight, [[FCOverlayStack shared] offsetBelowOrder:FCStackOrderAudio],
                                              kAudioBarGap, agreed);
    if (!NSEqualRects(f, _bar.frame)) {
        [_bar setFrame:f display:YES];
    }
    // Re-flow zones from the stashed needs (a name swap can change the split
    // without changing total width); the method caches and no-ops when stable.
    [self layoutZonesInBarWidth:f.size.width];
    if (!_bar.visible) [_bar orderFront:nil];
    [_bar orderWindow:NSWindowAbove relativeTo:_clock.windowNumber];
    // Drag-welding (2026-06-12): as a child window the bar moves ATOMICALLY
    // with the clock during drags — no chase lag. Idempotent.
    FCAttachOverlayToClock(_clock, _bar);
}

#pragma mark User actions

- (void)cycleDeviceForInput:(BOOL)isInput {
    // Explicit user choice — cancel any hijack guard watching this scope
    // (nil controller ⇒ no menu ever opened ⇒ no guard running).
    [_menuController noteExplicitDeviceSelectionForInput:isInput];
    FCAudioHALSnapshot *snap = _snapshot;
    NSMutableArray<NSNumber *> *devs = [NSMutableArray array];
    for (NSDictionary *d in [snap devicesForInput:isInput]) [devs addObject:d[@"id"]];
    if (devs.count == 0) return;
    AudioObjectID cur = [snap defaultDeviceForInput:isInput];
    NSUInteger idx = [devs indexOfObject:@(cur)];
    // Current default not in the real-device ring (e.g. a virtual device
    // grabbed it) → jump to the FIRST real device instead of wedging.
    NSUInteger next = (idx == NSNotFound) ? 0 : ((idx + 1) % devs.count);
    AudioObjectID target = (AudioObjectID)devs[next].unsignedIntValue;
    if (target == cur) return;   // single device — nothing to toggle to
    [self selectDeviceID:target forInput:isInput];
}

- (void)adjustVolumeForInput:(BOOL)isInput byPercent:(NSInteger)deltaPercent {
    // Read-modify-write runs as ONE block on the HAL queue, so rapid clicks queue up in order and
    // each step starts from the volume the previous one wrote (a snapshot could lag a click).
    float delta = (float)deltaPercent / 100.0f;
    [_hal performWrite:^{
        AudioObjectID dev = FCDefaultDevice(isInput);
        float vol = FCReadVolume(dev, isInput);
        if (vol >= 0.0f) FCWriteVolume(dev, isInput, vol + delta);   // <0: no volume control
    }];
}

// One OUT click. The read-plan-write runs as one block on the HAL queue, like the IN steps, so a
// burst of clicks applies in order and each starts from what the previous one wrote. Safety rules
// (no automatic raise, only a click unmutes, + on a muted output only unmutes): OutputVolumeControl.h.
- (void)performOutputAction:(FCOutputAction)action step:(float)step {
    NSString *outputOverride = _outputOverride;
    __weak typeof(self) weakSelf = self;
    [_hal performWrite:^{
        FCOutputOutcome outcome = FCApplyOutputAction(FCOutputTargetDevice(outputOverride), action, step);
        NSString *why = nil;
        switch (outcome) {
            case FCOutputOutcomeNoMuteControl:   why = @"✗ this output has no mute control"; break;
            case FCOutputOutcomeNoVolumeControl: why = @"✗ this output has no volume control"; break;
            case FCOutputOutcomeWriteFailed:     why = @"✗ macOS refused the change"; break;
            default: break;
        }
        if (!why) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            [weakSelf setTransientStatus:why forInput:NO seconds:2.5];
        });
    }];
}

#pragma mark Device-selection menu support (2026-06-11 pull-out menus)

- (NSMenu *)deviceSelectionMenuForInput:(BOOL)isInput {
    if (!_menuController) {
        _menuController = [[FCAudioDeviceSelectionMenuController alloc]
                              initWithIndicator:self];
    }
    return [_menuController menuForInput:isInput];
}

// The menu and the hijack guard read the latest snapshot (never the HAL) and ask for a fresh one,
// so a guard polling every 0.5 s sees state at most one read old.
- (NSArray<NSDictionary<NSString *, id> *> *)liveDevicesForInput:(BOOL)isInput {
    [_hal requestRead];
    return [_snapshot devicesForInput:isInput] ?: @[];
}

- (AudioObjectID)currentDefaultDeviceForInput:(BOOL)isInput {
    [_hal requestRead];
    return [_snapshot defaultDeviceForInput:isInput];
}

- (void)selectDeviceID:(AudioObjectID)devID forInput:(BOOL)isInput {
    if (devID == kAudioObjectUnknown) return;
    // Optimistic: the guard re-checks the default 0.5 s later and must see what was just chosen,
    // not the pre-write state (it would "restore" a second time).
    _snapshot = [_snapshot snapshotWithDefaultDevice:devID forInput:isInput];
    [_hal performWrite:^{ FCSetDefaultDevice(devID, isInput); }];
    [self render];               // instant feedback
}

- (AudioObjectID)liveDeviceIDMatchingName:(NSString *)name forInput:(BOOL)isInput {
    if (!name.length) return 0;
    for (NSDictionary *d in [self liveDevicesForInput:isInput]) {
        NSNumber *n = d[@"id"];
        NSString *liveName = d[@"name"];
        if (!liveName.length) continue;
        if ([liveName caseInsensitiveCompare:name] == NSOrderedSame ||
            [liveName rangeOfString:name options:NSCaseInsensitiveSearch].location != NSNotFound ||
            [name rangeOfString:liveName options:NSCaseInsensitiveSearch].location != NSNotFound) {
            return (AudioObjectID)n.unsignedIntValue;
        }
    }
    return 0;
}

- (BOOL)deviceIDStillExists:(AudioObjectID)devID {
    // Membership in the HAL's full device list (real, virtual and aggregate), as of the latest
    // snapshot; a reassigned or vanished ID is absent.
    return devID != kAudioObjectUnknown && [_snapshot.allDeviceIDs containsObject:@(devID)];
}

- (void)setTransientStatus:(NSString *)status forInput:(BOOL)isInput seconds:(NSTimeInterval)seconds {
    int i = isInput ? 0 : 1;
    _transientText[i]  = [status copy];
    _transientUntil[i] = status ? (CFAbsoluteTimeGetCurrent() + seconds) : 0;
    [self render];               // render ⏳/✗ (or restore the device name) now
}

// Active transient text for the scope, or nil when none/expired. Expiry is
// lazy — the 1Hz tick calls refresh anyway, so no timers needed.
- (NSString *)transientForInput:(BOOL)isInput {
    int i = isInput ? 0 : 1;
    if (!_transientText[i]) return nil;
    if (CFAbsoluteTimeGetCurrent() >= _transientUntil[i]) {
        _transientText[i] = nil;
        return nil;
    }
    return _transientText[i];
}

@end
