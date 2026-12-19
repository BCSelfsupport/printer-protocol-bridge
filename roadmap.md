# Roadmap

- [x] TwinCode follow-up to Thomas's test: interruption log in the run report (printer, code, times, reason, outcome), serial/reason kept on missed records, and consistent stop handling (loaded code cleared, in-flight print accounted, manual stop switches printing off like auto-stop). Unit-tested with stand-in printers; not yet run on real printers.
- [ ] TwinCode sequence-recovery policy: unchanged, waiting on Thomas's answers (did the rewinder keep moving, where did the delayed …17U mark land, was the CSV reloaded on purpose) and agreed acceptance criteria.
- [x] TwinCode split-trigger flag: a pair whose printers trigger more than 0.25 s apart stays printed but is flagged in the run report with the late printer and delay — tests pass with stand-in printers; not run on real printers.
- [x] TwinCode run report speed figures: rate now taken from the run's own print times (typical gap between prints), with whole-run average and longest gap; throughput verdict shown only when the run holds real printer cycle times — tests pass against Thomas's 18 Dec run.
- [x] Prepare a customer-ready TwinCode functionality overview and suggested Authentix engineering tests: 15-page Word/PDF guide with 30 scenarios, same-item pairing, shared-photocell branch risks, timeout/recovery distinctions, reporting and production-integration limitations. All pages visually checked; two overflow pages corrected; 54 existing TwinCode tests pass. Real-printer acceptance remains Authentix's responsibility.
- [x] Provide Andy with a ready-to-send response email to Thomas accompanying the TwinCode report.

- [ ] Configure Azure Artifact Signing for BestCode and signed CodeSync installer releases; paid Azure subscription confirmed, organisation validation and Public Trust certificate profile still required to remove Windows unknown-publisher blocking.
- [x] Add immediate update-installation progress and recovery feedback while CodeSync hands off to the Windows installer.

- [x] Prepare customer-ready Master PC implementation review and step-by-step setup guide in editable Word and PDF formats. Nine pages visually inspected; contents numbering and sign-off spacing corrected. Ten unit/regression checks and the two-viewer integration test rechecked; Windows/site commissioning remains an explicit release gate.

- [x] Build approved factory-only Master sharing and included read-only viewers: encrypted LAN pairing/approval/revocation, main-process and legacy-relay denials, overview, observed service values and paginated report history. Ten unit/regression tests and a two-viewer TLS integration test pass; viewer screens checked with an injected bridge at desktop/narrow sizes.
- [ ] Release and validate Master sharing on Windows with real printers — requires the external Windows installer workflow and customer-site access; Windows credential storage, firewall, physical-printer load and full installed-app end-to-end checks remain unverified.

- [x] Add draggable walls and doors with hatched walls, independent wall length/thickness, rotation and saved layout. Fifteen floor-plan tests pass; licensed browser flow verifies insertion, resizing, rotation, direct wall dragging and reload retention.

- [x] Correct transparent overlapping click areas and verify direct dragging without a preliminary selection click. Reproduced a printer wrapper intercepting a conveyor drag; corrected the library's inline pointer-event override. Exact overlapping-conveyor reproduction, printer controls and line-tag editing pass; full licensed navigation remains unverified.

- [x] Restore direct selection and dragging of floor-plan parts. Browser checks confirm conveyor click/drag moves only the conveyor, selected printer drag remains functional, and left-drag does not move the floor; five tests pass.

- [x] Prevent left-drag panning in Edit Layout and allow dragging anywhere within the selected object. Browser checks confirm only the selected printer moves, blank left-drag does not pan, and right-drag pans; five tests pass.

- [x] Add a direct line-tag control with editable name/title/ID and movable tags. Verified adding, naming, dragging, scaling and rotating a saved tag in the floor-plan editor; five tests pass.

- [x] Fix overlapping equipment blocking printer selection, dragging, resizing and rotation in the floor plan. Overlap reproduction now passes selection, 150% size, 90° rotation, dragging and overview opening; five floor-plan tests pass. Physical-printer navigation remains unverified.

- [x] Add production-floor view from printer overview, with draggable ID-linked printers, percentage scaling, rotation, and clickable overviews. All printer/equipment symbols are flat 2D. Five tests and isolated desktop/mobile editing checks pass; real printer status and licensed end-to-end entry remain unverified.
- [x] Add an indexed production-machine dropdown with piece-by-piece insertion and flat symbol previews.

- [x] Put usage in each printer's Messages screen; printer catalogue entries show without PC copies, named-only content reads preserve selection, and nozzle/solvent profiles persist per printer. 25 tests pass; isolated screen checked. Physical printer/full licensed navigation remains unverified.

- [x] Add Consumables ink/makeup calculator from the TCO workbook; automatic estimated message counts, no dot-source selector/manual entry, and commissioning warning. 25 tests and isolated screen checks pass. Full navigation remains licence-gated in the test browser.
- [x] Investigate existing BIN font format: three font files structurally decoded and A/B/C checked; current calculator retains accepted preview-based estimates. Remaining fonts and printer layout behavior are not yet verified or integrated.

- [x] Correct message-read fallback and font-height/template placement inconsistencies; 18 regression checks passed and What's New updated. Exact physical-printer reproduction remains unverified; preview editor access is product-key gated.

- [x] Show newly pushed emulated messages without switching printers — list regression and related transfer tests passed (12 tests); preview click-through remains product-key gated.
- [x] Retain the saved PC Library copy after every Push to Printer — successful transfer and reload retention tests passed; preview click-through remains product-key gated.
- [x] Remove PC Library swap-slot requirement and protect existing printer messages — additive transfer and same-name refusal tests passed; preview click-through remains product-key gated.
- [x] Fix all-printer selection when an emulated target does not yet contain a PC-saved message — all-13-printer regression and failure controls pass; preview click-through remains product-key gated.

- [x] Keep deleted emulated messages deleted after reload — regression tests passed.
- [x] Fix PC Library transfers to another emulated printer — cross-printer emulator test passed; preview click-through blocked by product-key screen.

- [ ] Diagnose regular CodeSync initial connection with no printer messages or readings — waiting for installed app version and FAIL tooltip/error from Andy's PC; live printer replies are unavailable in this preview.

- [x] Add missing What's New entries (left-edge fix, repeat print, firmware cable upload, offline cards, training videos)
- [x] Remove Developer Portal mentions from What's New entries (firmware, training videos, emulate toggle)
- [x] Floor plan: printer ID label closer to printer
- [x] Floor plan: printer ID spacing — slightly more gap
- [x] Floor plan: printer status beacon + emulator ink control for demo
