<script lang="ts">
  import TopBar from "../../lib/TopBar.svelte";
  import type { VariantProps } from "../types";

  let { worktree, mobile, linkedRepos, notifications, unreadCount, act }: VariantProps = $props();
</script>

<TopBar
  name={worktree.branch}
  {worktree}
  sshHost=""
  ide="vscode"
  {linkedRepos}
  isMobile={mobile}
  notificationHistory={notifications}
  {unreadCount}
  ontogglesidebar={() => act("Toggle sidebar")}
  onclose={() => act("Close")}
  onarchive={() => act("Archive")}
  onremove={() => act("Remove")}
  oneditlabel={() => act("Edit label")}
  onsettings={() => act("Settings")}
  onCiClick={(pr) => act(`CI of #${pr.number}`)}
  onReviewsClick={(pr) => act(`Comments of #${pr.number}`)}
  ondirtyclick={() => act("Open diff")}
  onartifactselect={() => act("Artifact")}
  onagentmodeswitched={() => act("Mode switched")}
/>
