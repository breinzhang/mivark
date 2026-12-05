use objc2::{
    DefinedClass, MainThreadOnly, Message, define_class, rc::Retained, runtime::AnyObject,
};
use objc2_app_kit::{
    NSApplication, NSButton, NSControl, NSLayoutAttribute, NSLayoutConstraint,
    NSUserInterfaceItemIdentification, NSView, NSWindow,
};
use objc2_foundation::{NSArray, NSRect, NSString};

define_class!(
    #[unsafe(super(NSButton))]
    #[name = "MivarkPrintSavePdfButton"]
    #[thread_kind = MainThreadOnly]
    #[ivars = Retained<NSControl>]
    struct SavePdfButton;

    impl SavePdfButton {
        #[unsafe(method(savePdf:))]
        fn save_pdf(&self, _sender: &AnyObject) {
            let native_pdf = self.ivars();
            if let (Some(action), Some(target)) = (native_pdf.action(), native_pdf.target()) {
                // Send the system button's existing primary action with its original sender.
                unsafe {
                    NSApplication::sharedApplication(self.mtm()).sendAction_to_from(
                        action, Some(&target), Some(native_pdf),
                    );
                }
            }
        }
    }
);

fn has_id(view: &NSView, id: &str) -> bool {
    view.identifier()
        .is_some_and(|identifier| identifier.to_string() == id)
}

fn find_view(root: &NSView, id: &str) -> Option<Retained<NSView>> {
    if has_id(root, id) {
        return Some(root.retain());
    }
    root.subviews().iter().find_map(|view| find_view(&view, id))
}

pub(super) fn replace_actions(sheet: &NSWindow) {
    let Some(root) = sheet.contentView() else {
        return;
    };
    let Some(print) = find_view(&root, "PDPrint").and_then(|view| view.downcast::<NSButton>().ok())
    else {
        return;
    };
    // The retained sheet and its content view keep the view hierarchy alive.
    let Some(footer) = (unsafe { print.superview() }) else {
        return;
    };
    let children = footer.subviews();

    // Only customize the known AppKit footer. If its controls or layout
    // change in another OS version, leave the entire system sheet intact.
    if children.len() != 4 || print.action().is_none() {
        return;
    }
    let child = |id| children.iter().find(|view| has_id(view, id));
    let (Some(cancel), Some(help), Some(native_pdf)) =
        (child("PDCancel"), child("PDHelp"), child("PDPDFCombo"))
    else {
        return;
    };
    let Ok(native_pdf) = native_pdf.downcast::<NSControl>() else {
        return;
    };
    if native_pdf.action().is_none() || native_pdf.target().is_none() {
        return;
    }

    let mut released = Vec::new();
    let mut print_has_trailing_anchor = false;
    for constraint in footer.constraints().iter() {
        // We only compare view identities; AppKit can also supply a layout guide.
        let first = unsafe { constraint.firstItem() };
        let second = unsafe { constraint.secondItem() };
        let same = |item: &Option<Retained<AnyObject>>, view: &NSView| {
            item.as_ref()
                .is_some_and(|item| std::ptr::eq(&**item, view.as_ref()))
        };
        let print_trailing = constraint.firstAttribute() == NSLayoutAttribute::Trailing
            && constraint.secondAttribute() == NSLayoutAttribute::Trailing
            && ((same(&first, &print) && same(&second, &footer))
                || (same(&first, &footer) && same(&second, &print)));
        if print_trailing {
            print_has_trailing_anchor = true;
        }
        if print_trailing
            || [&first, &second]
                .into_iter()
                .any(|item| same(item, &help) || same(item, &native_pdf))
        {
            released.push(constraint);
        }
    }
    if !print_has_trailing_anchor {
        return;
    }

    let save = SavePdfButton::alloc(sheet.mtm()).set_ivars(native_pdf.clone());
    let save: Retained<SavePdfButton> =
        unsafe { objc2::msg_send![super(save), initWithFrame: NSRect::ZERO] };
    save.setTitle(&NSString::from_str(crate::locale::text("printSavePdf")));
    save.setBezelStyle(print.bezelStyle());
    save.setControlSize(print.controlSize());
    save.setTranslatesAutoresizingMaskIntoConstraints(false);
    unsafe {
        save.setTarget(Some(&save));
        save.setAction(Some(objc2::sel!(savePdf:)));
    }

    NSLayoutConstraint::deactivateConstraints(&NSArray::from_retained_slice(&released));
    help.setHidden(true);
    native_pdf.setHidden(true);
    footer.addSubview(&save);
    NSLayoutConstraint::activateConstraints(&NSArray::from_retained_slice(&[
        save.trailingAnchor()
            .constraintEqualToAnchor_constant(&footer.trailingAnchor(), -20.0),
        save.leadingAnchor()
            .constraintEqualToAnchor_constant(&print.trailingAnchor(), 12.0),
        save.centerYAnchor()
            .constraintEqualToAnchor(&print.centerYAnchor()),
        save.widthAnchor()
            .constraintGreaterThanOrEqualToConstant(70.0),
    ]));
    footer.layoutSubtreeIfNeeded();
    // Preserve the original cancel/print controls and include the new button in Tab order.
    unsafe {
        save.setNextKeyView(print.nextKeyView().as_deref());
        print.setNextKeyView(Some(&save));
        cancel.setNextKeyView(Some(&print));
    }
}
