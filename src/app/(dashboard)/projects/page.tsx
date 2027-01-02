import { redirect } from "next/navigation"

/**
 * Legacy `/projects` route unified onto the main workspace `/` to preserve old
 * bookmarks without maintaining a duplicate session-list page.
 */
export default function ProjectsRedirectPage() {
  redirect("/")
}
