import ExpoModulesCore
import UIKit

/// One button of the side column, as the app gives it.
struct SideColumnItem: Record {
    @Field var id: String = ""
    /// An SF Symbol's name.
    @Field var symbol: String = ""
    @Field var label: String = ""
    @Field var testID: String = ""
    /// Drawn in place of the symbol: an account's initials.
    @Field var initials: String?
    @Field var enabled: Bool = true
    /// Something is under way that the person waits for, such as the glasses reconnecting: the symbol pulses.
    @Field var pulsing: Bool = false
}

/// Buttons the system keeps together in the column.
struct SideColumnGroup: Record {
    @Field var items: [SideColumnItem] = []
}

/// The app's own controls in the status column at the side of the screen (iPhone Duo folded, or opened in landscape),
/// given to the system as its own bar's buttons: Back as the leading item, at the top, and the other groups as trailing
/// groups below it, in order, each group's items top first.
///
/// The system puts them in the column itself, as it does for any app's navigation bar: under the status items, clear of
/// the camera, moved down when the camera's housing grows to show the microphone or camera indicator, and folded into
/// an overflow menu when the column is short. The view hosts a navigation controller of its own over the app, clear,
/// and lets every touch but those on its buttons through. Mount it over everything the column's buttons go above,
/// filling the window.
///
/// `onBarEdge` says on which side the system draws the column (`left`, `right`), or `null` where it draws none, at
/// mount and whenever that changes: the app draws its controls itself then.
class SideColumnBarView: ExpoView {
    let onPressItem = EventDispatcher()
    let onBarEdge = EventDispatcher()

    var back: SideColumnItem? { didSet { updateItems() } }
    var groups: [SideColumnGroup] = [] { didSet { updateItems() } }

    private let content = SideColumnBarContent()
    private lazy var navigation = UINavigationController(rootViewController: content)
    private var reportedEdge: String??

    required init(appContext: AppContext? = nil) {
        super.init(appContext: appContext)
        backgroundColor = .clear
        navigation.view.backgroundColor = .clear
        navigation.view.frame = bounds
        navigation.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        // Nothing of the bar but its buttons: no background, no title.
        let appearance = UINavigationBarAppearance()
        appearance.configureWithTransparentBackground()
        navigation.navigationBar.standardAppearance = appearance
        navigation.navigationBar.scrollEdgeAppearance = appearance
        navigation.navigationBar.compactAppearance = appearance
        content.navigationItem.title = ""
        addSubview(navigation.view)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            navigation.willMove(toParent: nil)
            navigation.removeFromParent()
        } else if navigation.parent == nil, let parent = parentViewController() {
            // A child of the app's view controller, so the system lays its bar out as the app's.
            parent.addChild(navigation)
            navigation.didMove(toParent: parent)
        }
        reportEdge()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        reportEdge()
    }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        reportEdge()
    }

    /// Only the bar's buttons take a touch: everything else goes to what is under the view.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        var view: UIView? = hit
        while let current = view, current !== self {
            if current is UIControl || String(describing: type(of: current)).contains("Button") { return hit }
            view = current.superview
        }
        return nil
    }

    private func parentViewController() -> UIViewController? {
        var responder: UIResponder? = next
        while let current = responder {
            if let controller = current as? UIViewController { return controller }
            responder = current.next
        }
        return nil
    }

    /// The side the system draws its column on, from the window's layout direction; nil where it draws none.
    private func barEdge() -> String? {
        #if compiler(>=6.4)
            if #available(iOS 27.1, *) {
                let rightToLeft = effectiveUserInterfaceLayoutDirection == .rightToLeft
                switch traitCollection.verticalBarEdge {
                case .leading: return rightToLeft ? "right" : "left"
                case .trailing: return rightToLeft ? "left" : "right"
                default: return nil
                }
            }
        #endif
        return nil
    }

    private func reportEdge() {
        guard window != nil else { return }
        let edge = barEdge()
        // Where the system draws no column, its bar would lie across the top: the app draws its controls itself.
        navigation.setNavigationBarHidden(edge == nil, animated: false)
        if let reported = reportedEdge, reported == edge { return }
        reportedEdge = .some(edge)
        onBarEdge(["edge": edge as Any])
    }

    /// Each button, by its id, kept from one update to the next, so that the bar changes what it shows in place rather
    /// than build its buttons anew, and a button that comes or goes slides in or out.
    private var buttons: [String: UIBarButtonItem] = [:]
    /// The ids of Back and of each group's items, as the bar was last given them.
    private var layout: [[String]] = []

    private func updateItems() {
        let item = content.navigationItem
        item.hidesBackButton = true
        let all = (back.map { [$0] } ?? []) + groups.flatMap { $0.items }
        for entry in all { configure(button(for: entry), entry) }
        let nextLayout = [back.map { [$0.id] } ?? []] + groups.map { $0.items.map(\.id) }
        guard nextLayout != layout else { return }
        let animated = window != nil && !layout.allSatisfy { $0.isEmpty }
        layout = nextLayout
        let apply = {
            item.leftBarButtonItems = self.back.map { [self.buttons[$0.id]!] } ?? []
            // In the column, the system lays the trailing groups out below Back in order, each group's items top first.
            item.trailingItemGroups = self.groups.map { group in
                UIBarButtonItemGroup(barButtonItems: group.items.compactMap { self.buttons[$0.id] }, representativeItem: nil)
            }
        }
        if animated {
            // Given new groups inside an animation, the system grows or shrinks the capsule around a button that comes
            // or goes and fades it in or out; a button's own `isHidden` isn't animated.
            let bar = navigation.navigationBar
            UIView.animate(withDuration: 0.3, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
                apply()
                bar.layoutIfNeeded()
            }
        } else {
            apply()
        }
        buttons = buttons.filter { id, _ in all.contains { $0.id == id } }
    }

    private func button(for item: SideColumnItem) -> UIBarButtonItem {
        if let button = buttons[item.id] { return button }
        let id = item.id
        let button = UIBarButtonItem(
            title: nil,
            image: nil,
            primaryAction: UIAction { [weak self] _ in self?.onPressItem(["id": id]) }
        )
        buttons[id] = button
        return button
    }

    private func configure(_ button: UIBarButtonItem, _ item: SideColumnItem) {
        button.image = image(for: item)
        button.accessibilityLabel = item.label
        button.accessibilityIdentifier = item.testID
        button.isEnabled = item.enabled
        if #available(iOS 17.0, *) {
            if item.pulsing {
                button.addSymbolEffect(.pulse, options: .repeating)
            } else {
                button.removeAllSymbolEffects()
            }
        }
    }

    private func image(for item: SideColumnItem) -> UIImage? {
        guard let initials = item.initials, !initials.isEmpty else {
            return UIImage(systemName: item.symbol) ?? UIImage(systemName: "circle")
        }
        // An account's initials in a ring, drawn as a template so the bar tints them as its other glyphs.
        let size = CGSize(width: 24, height: 24)
        return UIGraphicsImageRenderer(size: size).image { _ in
            let ring = UIBezierPath(ovalIn: CGRect(origin: .zero, size: size).insetBy(dx: 0.75, dy: 0.75))
            ring.lineWidth = 1.5
            UIColor.black.setStroke()
            ring.stroke()
            let text = initials as NSString
            let attributes: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 10, weight: .semibold),
                .foregroundColor: UIColor.black,
            ]
            let textSize = text.size(withAttributes: attributes)
            text.draw(
                at: CGPoint(x: (size.width - textSize.width) / 2, y: (size.height - textSize.height) / 2),
                withAttributes: attributes
            )
        }.withRenderingMode(.alwaysTemplate)
    }
}

/// The hosted navigation controller's screen: nothing of its own, clear, taking no touches.
private final class SideColumnBarContent: UIViewController {
    override func loadView() {
        view = UIView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
    }
}
