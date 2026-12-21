/** The package name every page names, and the cursor binding's plugin segment. */
export const PLUGIN_PACKAGE = "@we-the-rebel-alliance/gws-plugin"

/** The cursor binding's plugin: the source ids' first segment (`gws` in `gws.gmail`), as the contract's D16 has it. */
export const CURSOR_PLUGIN = "gws"

/** The most bytes of JSON one events page takes: both events declarations state this ceiling. */
export const PAGE_MAX_BYTES = 262_144

/** The `source` value that names the Gmail events feed. */
export const GMAIL_SOURCE = "gmail"
/** The Gmail search a read narrows to, and the order it reads in. */
export const GMAIL_SCOPE_KEYS: readonly string[] = ["query", "order"]

/** The `source` value that names the Calendar events feed. */
export const CALENDAR_SOURCE = "calendar"
/** The calendars a Calendar read names. */
export const CALENDAR_SCOPE_KEYS: readonly string[] = ["calendars"]

/** The `source` value that names the Chat events feed. */
export const CHAT_SOURCE = "chat"
/** Chat reads the whole account, so it declares no scope keys. */
export const CHAT_SCOPE_KEYS: readonly string[] = []

/** The `source` value that names the Drive events feed. */
export const DRIVE_SOURCE = "drive"
/** The Drive query a read narrows to. */
export const DRIVE_SCOPE_KEYS: readonly string[] = ["query"]
