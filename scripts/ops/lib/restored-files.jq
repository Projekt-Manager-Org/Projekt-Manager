# Sorts what recover-objects.ts saved (its index.json) after a restore: each
# entry gets a `verdict`, and `to`, its place in the folder for the company.
# Without `to`: files the database has, previews, and what cannot be read.
#
# $db: what the restored database knows — `keys` of its files, `numbers` of
# its invoices, `projects` by id.

def is_invoice: .key | startswith("invoices/");
def safe: gsub("[^A-Za-z0-9._-]"; "_");
def one: .invoiceNumber // .key;

($db[0].keys | INDEX(.)) as $known_keys
| ($db[0].numbers | INDEX(.)) as $known_numbers
# An invoice number is given out again only after an attempt to issue that was
# cut off: of several PDFs the newest counts. Same for the versions of a file.
# The others are kept as well: the order is a strong hint, no proof.
| (reduce (map(select(.outcome == "recovered")) | sort_by(.lastModified)[]) as $e
    ({}; .[$e | one] = $e.versionId)) as $newest
| map(
    (.key | split("/")[1] // "") as $project_id
    | $db[0].projects[$project_id] as $project
    | .verdict =
        if $known_keys[.key] then "in the database"
        elif .key | endswith(".thumb") then "preview"
        elif .outcome == "failed" then "unreadable"
        elif is_invoice and $known_numbers[.invoiceNumber // ""] then "duplicate"
        elif $newest[one] != .versionId then "duplicate"
        elif is_invoice then "invoice"
        else "upload" end
    # Typed in by users, and printed on the operator's terminal.
    | .project = ($project.title // "a project the backup does not have" | gsub("[[:cntrl:]]"; ""))
    | (.file // "/" | split("/") | last | sub(" \\([0-9]+\\)"; "")) as $name
    | .to =
        if .verdict == "invoice" then "invoices/\($name)"
        elif .verdict == "upload" then
          "uploads/\($project.number // "unknown-project-\($project_id)" | safe)/\($name)"
        elif .verdict == "duplicate" then "duplicates/\(.file | ltrimstr("files/"))"
        else null end)
