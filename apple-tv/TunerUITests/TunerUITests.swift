import XCTest

// Walks the app with the Siri Remote on a real Apple TV. After each press it records what has focus (label and
// frame) and a screenshot, so layout and focus can be checked without anyone holding the remote. Lines starting
// "TUNER:" in the xcodebuild log are the focus trail; the screenshots are attachments in the result bundle.
final class TunerUITests: XCTestCase {
    private let app = XCUIApplication()
    private let remote = XCUIRemote.shared
    private var step = 0

    override func setUp() {
        continueAfterFailure = true
        app.launch()
        // Signed in and the channels loaded: the Live tab's chips are up
        _ = app.buttons["On now"].waitForExistence(timeout: 20) // quick now the channel list is saved on the TV
        // ...and the guide is in, so the Live grid has cards
        let waiting = app.staticTexts["Waiting for the guide…"]
        let gone = NSPredicate(format: "exists == false")
        _ = XCTWaiter.wait(for: [expectation(for: gone, evaluatedWith: waiting)], timeout: 120)
        sleep(4)
    }

    private func focused() -> String {
        let el = app.descendants(matching: .any).element(matching: NSPredicate(format: "hasFocus == true"))
        guard el.exists else { return "nothing" }
        let f = el.frame
        let label = el.label.isEmpty ? el.identifier : el.label
        return "\(el.elementType.rawValue) “\(label.prefix(60))” at x \(Int(f.minX)) y \(Int(f.minY)) w \(Int(f.width)) h \(Int(f.height))"
    }

    // Finding the focused element walks the whole on-screen tree, which takes seconds on the long lists, so the
    // trail is opt-in: TEST_RUNNER_TUNER_FOCUS=1 xcodebuild test ... Screenshots are always taken.
    private let trail = ProcessInfo.processInfo.environment["TUNER_FOCUS"] == "1"

    private func note(_ name: String) {
        step += 1
        let line = String(format: "%02d %@: focus %@", step, name, trail ? focused() : "(off)")
        print("TUNER: \(line)")
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = String(format: "%02d-%@", step, name)
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func press(_ b: XCUIRemote.Button, _ name: String, wait: UInt32 = 1) {
        remote.press(b)
        sleep(wait)
        note(name)
    }

    // Plays the second channel in the Live grid and leaves it playing (for the "opens on the last channel" check)
    func testPlayChannel() {
        press(.down, "down-1")
        press(.down, "down-2")
        press(.select, "play", wait: 6)
    }

    // Opens on the last channel; guide, then back twice should land on Live
    func testGuideBack() {
        note("launch")
        press(.select, "open-guide", wait: 2)
        press(.menu, "back-1", wait: 2)
        press(.menu, "back-2", wait: 2)
    }

    // Reopens where you left off: a menu if you'd backed out to one, else the channel that was playing
    func testResumeWhereLeftOff() {
        note("launch")
        if focused().contains("w 1920 h 1080") { press(.menu, "leave-resumed-channel", wait: 2) }
        for _ in 0..<5 { remote.press(.left) }       // tab bar: all the way to Search…
        sleep(1)
        press(.right, "tab-live", wait: 1)          // …then Live, Movies, Shows
        press(.right, "tab-movies", wait: 1)
        press(.right, "tab-shows", wait: 3)
        app.terminate()
        app.launch()
        sleep(8)
        note("relaunch-expect-shows")
        press(.left, "tab-movies", wait: 1)
        press(.left, "tab-live", wait: 3)
        press(.down, "down-1")
        press(.down, "down-2")
        press(.select, "play", wait: 5)
        app.terminate()
        app.launch()
        sleep(8)
        note("relaunch-expect-channel")
        press(.menu, "back-to-live", wait: 2)
    }

    func testGuideOverPicture() {
        note("launch")
        press(.down, "down-to-chips")
        press(.down, "down-to-grid")
        press(.select, "play-channel", wait: 8)
        press(.select, "open-guide", wait: 2)
        press(.right, "guide-right-1")
        press(.right, "guide-right-2")
        press(.left, "guide-left")
        press(.up, "guide-up-to-chips")
        press(.right, "guide-chip-right", wait: 2)
        press(.down, "guide-down-to-cards")
        press(.menu, "guide-close", wait: 2)
        press(.menu, "leave-player", wait: 2)
    }

    func testShowsGrid() {
        note("launch")
        press(.right, "tab-right-1", wait: 2)
        press(.right, "tab-shows", wait: 10)
        press(.down, "down-to-chips")
        press(.down, "down-to-row-1")
        press(.down, "down-to-row-2")
        press(.down, "down-to-row-3")
        press(.down, "down-to-row-4")
        press(.right, "right-in-row")
        press(.up, "up-1")
        press(.up, "up-2")
        press(.up, "up-3")
    }

    func testShowEpisodes() {
        press(.right, "tab-right-1", wait: 2)
        press(.right, "tab-shows", wait: 10)
        press(.down, "down-to-chips")
        press(.down, "down-to-row-1")
        press(.select, "open-show", wait: 10)
        press(.down, "down-1", wait: 2)
        press(.down, "down-2", wait: 2)
        press(.down, "down-3", wait: 2)
        press(.down, "down-4", wait: 2)
    }

    // Search for a show by name, open it and walk its episode list (checks episode names)
    func testSearchShowEpisodes() {
        let name = ProcessInfo.processInfo.environment["TUNER_SHOW"] ?? "Stick"
        press(.left, "tab-search", wait: 2)
        press(.down, "to-keyboard", wait: 2)
        app.typeText(name.lowercased())
        sleep(8)
        note("typed")
        let hit = { self.focused().contains("“\(name),") || self.focused().contains("“\(name)”") }
        for i in 0..<8 where !hit() {
            press(.down, "find-down-\(i)")
        }
        for i in 0..<12 where !hit() {
            press(.right, "find-right-\(i)")
        }
        press(.select, "open-show", wait: 10)
        for i in 0..<4 { press(.down, "down-\(i)", wait: 2) }
    }
}
