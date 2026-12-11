# Changelog

All notable changes to Rice2Net are listed here.

---

## [2.1.0]

### Added
- **Empty-Canvas Start Menu & Theme-Aware Logos (`index.html`, `style.css`, `app/data.js`, `app/ui.js`, `figures/rice2net_logo_dark.png`, `figures/rice2net_logo_light.png`):**
  - Replaced heavy automatic global-network loading on startup (`1,556,409` edges) with an instant empty-canvas start screen displaying transparent dark/light Rice2Net logos (preserving all rice grains inside the bowl "c"), live database readiness stats (`GET /api/network/meta`), drag-and-drop import support, and three start actions: **Show Global Network**, **Filter Subnetwork**, and **Import Network**.
  - Added a dedicated **Imported Network Start Menu** shown when clearing the canvas while working with an imported network (`Imported network ready · X connected genes · Y edges`), replacing **Import Network** with **Clear Imports** (*Return to reference database*) and scoping **Show Global Network** / **Filter Subnetwork** to the active imported dataset.
  - Clicking **Filter Subnetwork** or **Import Network** from the start menu closes all other open Control Panel sections before expanding and focusing only the target tab.
- **On-Demand Database Query Endpoints & Cached Server Gene Catalog (`server/server.js`, `server/community_discovery.js`, `app/api.js`):**
  - Added a lazily cached, startup-warmed server-side gene alias catalog (`46,036` genes resolving RAP gene/transcript IDs, MSU IDs with/without `LOC_` and isoforms, symbols, identifiers, and `tf_id`).
  - Added `GET /api/network/meta` (cached Z-Score bounds and gene/edge summary counts), `POST /api/network/subnetwork` (gzipped `compact-v1` target-centered BFS extraction with `depth`, `connectNeighbors`, `prune`, `minZ`, and rogue target preservation), `POST /api/network/expand` (1st-degree neighbor and optional cross-edge expansion at `minZ`), `GET /api/network/node/:id/neighbor-count` (indexed expand-availability check for the Select-mode context menu), and `POST /api/network/nodes/resolve` (batch lightweight node type/alias hydration for custom imports without loading the global network).
  - Extended `POST /api/analyze/community-discovery`, `POST /api/analyze/ora`, and `POST /api/analyze/term-genes` with cached server-side global-network background resolution (`zScoreThreshold`), ensuring **All genes in global network** ORA works accurately even when the global network has not been loaded client-side.
  - Implemented matching Static Web Demo support for all new `RICE2NET_API` adapter methods in `app/api.js`.
- **Top-Left "Clear Canvas" Button (`index.html`, `style.css`, `app/controls.js`):**
  - Replaced the **Clear Targets** button inside Target Explorer with a **Clear Canvas** button positioned immediately to the right of the Pan/Select/Auto-Fit toolbar (`#canvas-top-left`).
- **System Theme Auto-Detection & Full-App / Homepage Dark & Light Mode (`index.html`, `style.css`, `homepage.html`, `homepage_styles.css`, `app/globals.js`, `app/controls.js`):**
  - Added synchronous `<head>` detection of the user's system/browser color scheme (`window.matchMedia("(prefers-color-scheme: light)")`) before first paint (preventing theme flicker) and subscribed to live OS/browser theme changes unless manually overridden in-session.
  - Added full Dark/Light theming to both the embedded homepage overlay (`#homepage-overlay`) and standalone `homepage.html`, including a synced hero theme toggle pill (`#homepage-theme-toggle`), dark/light hero logo swapping (`rice2net_logo_dark.png` / `rice2net_logo_light.png`), inverted/screen-blended hero network backdrop in Dark Mode, white-framed scientific figures (`db_structure.svg` and plots), and a high-contrast light surface framing all 4 institution footer logos in Dark Mode.
  - Added `adaptColorForTheme()` and `resolveClusterColorForTheme()` in `app/globals.js` to adapt arbitrary cluster colors (all 14 Neo4j curated global clusters, Infomap discovered clusters, and imported clusters) to maintain WCAG-level contrast (`≥ 4.2:1`) on both `#1a1a1a` (dark) and `#ffffff` (light) canvases while preserving hues and honoring user-picked colors in the theme they were selected in.

### Changed
- **On-Demand Subnetwork Filtering, Node Expansion & Non-Blocking Exit Flows (`app/filter.js`, `app/interactions.js`, `app/data.js`, `app/core.js`, `app/analyze.js`, `app/controls.js`):**
  - Collapsed **Target Explorer** by default on startup, with **Z-Score Threshold** bounds initialized immediately from `GET /api/network/meta`.
  - Switched `runFilter()`, `expandNode()`, Select-mode context-menu expand checks, and custom-import `hydrateMetadata()` to query the backend on demand when the global network is not loaded in memory (while preserving instant client-side execution once the global or an imported network is loaded).
  - Updated **Clear Canvas**, **Clear Imports** / import `✕` close actions, legacy `resetToFull()`, and popping the final remaining node (`popNode()`) to return immediately to the Reference Database or Imported Network start menu instead of forcing a heavy global-network reload; clicking **Show Global Network** again restores from the in-memory session cache when already fetched.
- **Complete Theme Token Overhaul, Node/Edge Palettes & Frosted Floating Panels (`style.css`, `app/globals.js`, `app/sim.js`, `app/exporters.js`, `app/data.js`, `app/analyze.js`, `app/filter.js`, `app/interactions.js`, `app/kegg.js`, `app/legends.js`, `app/controls.js`):**
  - Replaced hardcoded dark UI styles with a unified CSS custom-property token system (`:root` dark + `:root.light-mode, body.light-mode` light, including native `color-scheme`) across the Control Panel sidebar, toolbar, Clear Canvas button, context menu, loader, drag-and-drop overlay, tooltips, Web Demo badge/notice, Node/Edge Details modals, ORA Report modal, stacked gene-list popup, and enlarged Motif Sequence Logo modal.
  - Replaced hardcoded dark inline styles across Node Details (`CONNECTIONS`, `GO TERMS`, `MAPMAN ANNOTATIONS`, `KEGG PATHWAYS`, `UNIPROT ENTRIES`), Edge Details (`TF-Promoter Binding Events` and theme-reactive SVG motif logo axes), ORA notices/links, Z-Score controls, and legends so all text, icons, links, and trees remain clearly readable in both themes.
  - Refined `DARK_PALETTE` and `LIGHT_PALETTE` node colors (`TF`, `Predicted`, `Target`, `AnnotatedGene`, `Gene`) and 1-to-1 hue-aligned 12-color cluster palettes, tuned Light Mode heavy-graph edge rendering (`sim.js`, `exporters.js`) to a lighter silver-grey mesh, and added frosted card backdrops to `#stats` and `#legend` so legends remain legible even over the 1.55M-edge Global Network.
- **Sidebar About Button Logo (`index.html`, `style.css`):**
  - Replaced the written `"Rice2Net"` text in the bottom sidebar **About** button with the transparent Rice2Net logo (automatically swapping between dark and light variants with the active theme).
- **Documentation (`README.md`, `homepage.html`):**
  - Updated *Usage*, *Target Explorer*, *Import*, *Client Modules*, and *Server Communication* sections to document the v2.1.0 empty-canvas startup, **Clear Canvas** / **Clear Imports** workflow, and on-demand API endpoints.

### Fixed
- **Body Class Preservation, Subnetwork Regulation Persistence & Empty-State Guards (`app/graph.js`, `app/data.js`, `app/core.js`, `app/exporters.js`, `app/controls.js`, `style.css`):**
  - Updated `setMode()` in `app/graph.js` to toggle `mode-pan` / `mode-select` via `classList` so switching modes never clears `light-mode`, `empty-canvas`, `hide-clusters`, or `is-loading`.
  - Mirrored regulatory annotations onto `RAW_DATA.workingLinks` in `fetchRegulationEdges()` so adjusting the Z-Score slider on an on-demand subnetwork preserves directional regulation edges.
  - Lazily initialized the D3 simulation in `runLocalPhysics()` for non-heavy graphs, guarded `exportPNG()` and `recalculateStatic()` when the canvas is empty, and added right padding to `.detail-title` so wide Edge Details headers never overlap `#detail-close`.
- **Single-Click "Go to App" Entry from Root & Standalone Homepage (`homepage.html`, `deploy/rice2net.conf`):**
  - Updated standalone `homepage.html` so clicking **Go to App** sets `sessionStorage.skipHomepage = "true"` before navigating to `index.html`, preventing `index.html` from immediately re-displaying the homepage overlay and requiring a second click.
  - Updated Nginx root routing in `deploy/rice2net.conf` to serve `index.html` first at `/` (matching local and GitHub Pages hosting so **Go to App** enters the app on the first click without reloading).

---

## [2.0.4]

### Added
- **Promoter-Binding Motif Sequence Logos (`server/server.js`, `app/api.js`, `app/interactions.js`, `style.css`, `tools/export_demo_bundle.js`, `demo_data/regulation.json`):**
  - Exposed `Motif.pwm` (`[A, C, G, T]` probability matrices) from `GET /api/network/edges/binds`, deduplicated `pwmsByMotif` from `POST /api/network/edges/binds`, and `pwmsByMotif` in `demo_data/regulation.json` (plus `tools/export_demo_bundle.js`) so motif logos and PWM exports work in both Neo4j backend and Static Web Demo modes.
  - Replaced the `Motif ID` column in Edge Details with a **Motif** column rendering each motif ID above a borderless, column-width, aspect-preserving vector SVG DNA sequence logo computed in information-content bits ($R_i = 2 - H_i$).
  - Clicking any inline sequence logo opens an enlarged preview modal displaying the motif ID, source badge, length, consensus sequence, per-position bit hover breakdowns, **Download Logo (.svg)**, and **Download PWM (.tsv)**.
- **Promoter-Binding Events TSV Exports with PWMs (`index.html`, `app/exporters.js`, `app/analyze.js`, `app/interactions.js`):**
  - Added an **Export Binding Events (.tsv)** button inside *Analyze → Promoter-Binding Motifs* (shown when regulatory edges are found) that batch-fetches via `RICE2NET_API.getBindsBatch` and downloads `promoter_binding_events.tsv` across every visible directed regulation edge (including both directions for bidirectional edges), filtered by the active motif sources and respecting the active **Locus ID Format** (`RAP IDs` / `MSU IDs`).
  - Added a **Download (.tsv)** button directly inside the Edge Details **TF-Promoter Binding Events** toolbar to download the individual edge's binding events (`promoter_binding_<Source>_to_<Target>.tsv`) with matching columns (`Source`, `Target`, `Weight`, `Z_Score`, `Sign`, `Motif_ID`, `Motif_Source`, `Matched_Sequence`, `Strand`, `Position`, `Position_Start`, `Position_Stop`, `P_Value`, `Q_Value`, `Occurrence`, and `PWM`) and TSS-relative coordinates, plus a request-sequence guard preventing stale async responses when switching edges rapidly.
- **UI Control Hover Descriptions (`style.css`, `app/ui.js`, `index.html`, `app/controls.js`, `app/legends.js`, `app/interactions.js`, `app/analyze.js`, `app/kegg.js`):**
  - Added a theme-aware floating hover tooltip (`#ui-hover-tooltip`) driven by delegated `data-tooltip` attributes across all static and dynamic interactive controls (toolbar, sidebar inputs/sliders/toggles/buttons, dynamic Z-Score slider, context menu, legends, Edge/Node Details, ORA Report modal, term-gene popup, and KEGG viewer), providing concise control summaries with a hint to **About Rice2Net** for complete documentation.

### Changed
- **Refreshed Edge Details Promoter-Binding Table (`app/interactions.js`, `style.css`):**
  - Redesigned the Edge Details **TF-Promoter Binding Events** table to match the ORA Report styling, with a toolbar header showing motif and unique occurrence counts alongside **Download (.tsv)**, clean borderless sticky uppercase headers, soft horizontal group dividers, source and strand badges, tabular monospace metrics, and full Dark/Light mode parity.
- **Documentation (`README.md`, `homepage.html`):**
  - Updated *Usage → Analyze → Promoter-Binding Motifs*, *Usage → Export → Locus ID Format*, and Architecture module/endpoint descriptions to document motif sequence logos, bulk and per-edge promoter-binding TSV exports with PWMs, and UI hover descriptions.

---

## [2.0.3]

### Changed
- **Default Rogue Gene Visibility (`app/filter.js`, `app/core.js`):**
  - Rogue genes now remain hidden by default across app startup, file imports, and targeted subnetwork filtering, showing automatically only when every target in a filtered subnetwork is a rogue node (users can still toggle **Rogue Gene** on/off from the legend at any time).
- **Static Web Demo Cluster Initialization (`app/data.js`):**
  - Disabled automatic loading of precalculated clusters on Static Web Demo startup and revert so the Web Demo starts cleanly without preloaded cluster overlays, while keeping on-demand client-side **Community Discovery** and cluster import fully active.

---

## [2.0.2]

### Added
- **Global-Network ORA Background (`index.html`, `app/analyze.js`, `app/static_analyze.js`, `server/community_discovery.js`):**
  - Added **All genes in global network** as the default ORA background option (collecting all genes connected in the master network at the active Z-Score threshold across both backend and Static Web Demo modes).
- **C++17/OpenMP Global Layout Engine & Compact Init Streaming (`tools/compute_layout.cpp`, `tools/run_layout_hpc.slurm`, `server/server.js`, `app/data.js`):**
  - Added a multi-threaded C++17/OpenMP D3 v7 force-directed layout engine to precompute global `z ≥ 1.0` coordinates across all `21,169` expressed genes and `1,556,409` edges.
  - Upgraded `GET /api/network/init` to stream a gzip-compressed compact integer-indexed payload (`compact-v1`) for fast startup and reduced memory footprint.
- **Full v2.0 Static Web Demo (`demo_data/`, `app/static_analyze.js`, `vendor/infomap.umd.js`, `tools/export_demo_bundle.js`):**
  - Upgraded the GitHub Pages Static Web Demo bundle (`1,223` genes, `35,037` edges, `11` clusters, `1,137` regulatory edges) with zero-backend client-side **Infomap** WebAssembly + exact Hypergeometric/BH-FDR ORA, cluster merging, and interactive `X`/`Y` overlap gene popups.

### Changed
- **Updated Global Network (`z ≥ 1.0`) & 14 Curated Global Clusters in Neo4j (`tools/populate_z075_network_neo4j.js`, `tools/populate_global_clusters_neo4j.js`):**
  - Expanded the global coexpression network in Neo4j from `z ≥ 1.28` (`824,461` edges) to `z ≥ 1.0` (`21,169` connected genes; `1,556,409` signed `INTERACTS_WITH` edges: `1,447,263` `+` and `109,146` `-`).
  - Replaced the 8 earlier global clusters with **14 curated functional clusters** (`Markov Time = 1`, global-network annotated background at `z ≥ 1.0`, `FDR ≤ 0.05`, spanning `19,547` `BELONGS_TO_CLUSTER` edges and `2,270` precomputed `ENRICHED_IN` ORA edges: `1,399` `GOTerm`, `780` `MapMan`, `91` `Pathway`; `164,776` total nodes and `23,976,141` total edges).
- **Default Z-Score Threshold & Analyze / Cluster Legend UI (`index.html`, `app/globals.js`, `app/analyze.js`, `app/legends.js`, `app/core.js`, `app/data.js`, `app/exporters.js`):**
  - Lowered the default Z-Score threshold at initialization from `1.28` to `1.00`.
  - Removed the *All genes in visible network* background option in favor of *All genes in global network* (default), renamed *No background* to *All genes in rice genome*, and cleaned up the *Custom Background Genes* label.
  - Collapsed the **Community Discovery** submenu by default when opening **Analyze**.
  - Decluttered the **Clusters** legend (header ORA report shortcut + show/hide all toggle; click cluster name to open its ORA Report; rename, merge, and delete actions consolidated inside the ORA Report modal).
- **Updated Figures & Documentation (`README.md`, `homepage.html`, `figures/db_structure.svg`, `figures/violin_half.png`, `figures/sat_auroc.png`, `figures/rice2net_scheme.png`):**
  - Updated AUROC performance tables and plots (`figures/violin_half.png`, `figures/sat_auroc.png`) for the `z ≥ 1.0` global network (GO: `1,788` terms, Macro AUROC `0.6949`, Micro AUROC `0.8314`; MapMan: `780` bins, Macro AUROC `0.7440`, Micro AUROC `0.7905`).
  - Updated `figures/db_structure.svg` to depict `Cluster` (`BELONGS_TO_CLUSTER` and dashed `IS_ENRICHED` links) and `GOTerm` `SUBCATEGORY` hierarchies, refreshed `figures/rice2net_scheme.png`, and updated all README/homepage cluster, architecture, and database statistics tables.

---

## [2.0.1]

### Added
- **Cluster Merging in ORA Reports (`app/analyze.js`):**
  - Added a **Merge into… / Merge** control directly to the right of **Delete Cluster** inside the ORA Report toolbar; merging combines all unique genes into the receiving cluster (keeping its name and color) and automatically re-runs ORA enrichment (supported in both backend and Static Web Demo modes).
- **Interactive ORA Overlap Gene Popups (`app/analyze.js`, `server/community_discovery.js`, `app/static_analyze.js`):**
  - Made both `X` (overlapping cluster genes) and `Y` (background genes belonging to the term) clickable in the ORA Report `Overlap (k/M)` column.
  - Clicking `X` or `Y` opens a searchable gene list popup where every gene is clickable to open its full Node Details popup, with **Download Genes + Metadata (.tsv)** and **Download Gene List (.txt)** buttons at the top.

### Changed
- **Standardized Gene Identifier Display (`app/interactions.js`, `app/analyze.js`):**
  - Standardized gene labels across edge hover tooltips, Edge Details headers, Node Details `CONNECTIONS`, and ORA gene lists/popups to consistently use the node `identifier` (`getNodeDisplayText`), matching the node hover tooltip.

### Fixed
- **Rogue Gene Two-State Visibility (`app/legends.js`, `app/graph.js`, `app/sim.js`, `app/filter.js`, `app/data.js`, `app/ui.js`, `app/interactions.js`, `app/exporters.js`, `app/analyze.js`):**
  - Restricted the **Rogue Gene** legend toggle strictly to two states (**Shown** / **Hidden**).
  - Fixed hiding rogue genes so all rogue nodes (including rogue targets) disappear cleanly from the plot, counts, quadtree, and exports when hidden, while preserving automatic default display of rogue targets when calculating a targeted subnetwork that includes rogue targets.

---

## [2.0.0]

### Added
- **In-App Community Discovery & ORA (`Analyze → Community Discovery`):**
  - Integrated official WebAssembly **Infomap** (`@mapequation/infomap`) and exact upper-tail Hypergeometric **ORA (Over-Representation Analysis)** with per-source Benjamini–Hochberg FDR (`@stdlib/stats`) directly in the Node.js backend (`server/community_discovery.js`) and frontend (`app/analyze.js`).
  - Runs strictly on the currently visible nodes and edges with configurable **Markov Time** (default `1`), **Background Gene Set** (*All genes in visible network*, *No background*, or *Custom list* via text input or file upload), **Background Gene Scope** (*Only annotated* vs. *All genes*), and **Adjusted p-value Threshold** (default `0.05`).
  - Filters results to display only clusters with significantly enriched ORA terms across `GO:BP`, `GO:MF`, `GO:CC`, `MapMan` (excluding bin `35: not assigned`), and `KEGG`.
- **Interactive Cluster Management & ORA Report:**
  - Users can rename (inline in the legend or report), recolor (live color picker preserving custom colors across theme changes), toggle visibility, inspect, and delete individual clusters.
  - Added an interactive **ORA Report** modal featuring source filter chips, 3-level multi-parameter sorting (*Order by → Then → Then* plus clickable column headers), horizontal **Fold** bar plots on a shared 0-to-max axis (light-green to dark-red color scale), clickable overlapping gene lists, and TSV exports for ORA tables and cluster gene lists.
- **Promoter-Binding Motifs Submenu (`Analyze → Promoter-Binding Motifs`):**
  - Added a dedicated motif search panel allowing users to select supporting motif databases (**PlantTFDB**, **JASPAR Core**, **JASPAR Unvalidated**, and **CIS-BP**).
  - Updated `POST /api/network/edges/regulates` and `GET/POST /api/network/edges/binds` to filter by the four boolean source flags on `REGULATES` relationships and matching `Motif.source` entries.
  - Regulation edges now appear in the Edge Legend (in the show state) only after running a search; toggling them hides/shows current edges without re-querying the database, and re-running clears all prior regulation edges first.
- **GO DAG Hierarchy & Precomputed Global Clusters in Neo4j:**
  - Added `tools/populate_go_dag_neo4j.js` to store `9,586` `IS_A` and `823` `PART_OF` edges across `6,614` `GOTerm` nodes directly in Neo4j (backfilling `name`/`domain` on 595 previously incomplete terms) for self-contained true-path GO DAG propagation.
  - Added `tools/populate_global_clusters_neo4j.js` to populate 8 curated global network clusters (`21,075` `BELONGS_TO_CLUSTER` edges and `1,776` precomputed `ENRICHED_IN` ORA edges) for instant startup (`164,770` total nodes and `23,245,227` total edges).
- **New Backend Endpoints (`server/server.js`):**
  - Added `POST /api/analyze/community-discovery` (with a 64 MB JSON body limit for large networks), `POST /api/analyze/ora` (ORA-only re-analysis for imported clusters), and `POST /api/analyze/term-genes` (on-demand overlap gene resolution for DB-stored clusters).
- **Cluster Round-Trip Export & Import:**
  - Added cluster metadata (gene memberships, names, colors, and adjusted p-value threshold) to Layout JSON, Edges TSV (`#RICE2NET_*` header lines + `Source_Cluster`/`Target_Cluster` columns), and Genes TSV exports (`app/exporters.js`).
  - Importing JSON or TSV files containing cluster metadata now automatically restores the clusters and runs ORA-only re-analysis (`app/core.js`, `app/analyze.js`).

### Changed
- **Standardized UI Terminology & Messages:**
  - Standardized user-facing labels to use **ORA** instead of *Enrichment*, removed the redundant header `ORA` button on the Cluster legend, and simplified `"Markov Time (Infomap)"` to `"Markov Time"`.
  - Updated loader and status messages across the app for clarity and consistency (e.g., `"Fetching network topology"`, `"Fetching promoter-binding motif occurrences"`, `"Generating high-resolution image"`, `"Loading gene annotations"`).
- **Re-enabled Global Clusters by Default:**
  - Re-enabled `CLUSTERS_ENABLED` with stable ID-based `CLUSTER_STATE` tracking across rendering, details, legends, and PNG/tabular exports, and ensured reverting from imported networks always resets in-memory clusters and regulation overlays cleanly before reloading DB clusters.
- **Replaced Redundant IRP Score with Dynamic Z-Score Filter:**
  - Removed the redundant `irp` property (identical to `weight`) from all `824,461` `INTERACTS_WITH` edges in Neo4j (`tools/migrate_remove_irp_neo4j.js`) and stripped redundant `irp` fields from `demo_data/network.json` and `GET /api/network/init` (which now streams `weight`, `z_score`, and `sign`).
  - Replaced the fixed `0–1` IRP threshold slider with a dynamic **Z-Score** threshold slider (`default = 1.28`) whose min/max range adapts to the loaded network's `z_score` values and automatically hides from the UI when the active network has no `z_score` values.
  - Updated Target Explorer subnetwork filtering (`runFilter`) and node expansion (`expandNode`) to respect the current Z-Score slider value rather than resetting it, so adjusting the threshold and clicking *Filter Subnetwork* recalculates the targeted network accordingly.
  - Removed redundant `IRP Score` rows/columns from edge details, node connections, and exports (`Weight` is kept, and `Z-Score` / `Z_Score` / `z_score` is displayed and exported/imported whenever present).
- **Updated Documentation:**
  - Updated `README.md` and `homepage.html` with explicit attribution for the Infomap (`@mapequation/infomap`) and ORA (`@stdlib/stats` Hypergeometric PMF + BH-FDR, GO `go-basic.obo` DAG propagation) methodologies, the new `Analyze` workflows, the Z-Score filter, the 8 global clusters, and current Neo4j database statistics.

### Fixed
- **Sidebar Textarea Overflow (`style.css`):**
  - Added `box-sizing: border-box` to sidebar inputs and textareas so both the Target Genes box and Custom Background box stay cleanly aligned inside their containers.
- **Server Restart Cleanup (`start_app.sh`):**
  - Fixed `pkill` pattern (`node.*server\.js`) so re-running `start_app.sh` properly stops older `node --max-old-space-size=8192 server.js` instances instead of leaving stale backend processes bound to port `3000`.

---

## [1.1.0]

### Added
- **Static Web Demo (`demo_data/`):**
  - Added a static web demo built from a thiamine biosynthesis subnetwork (679 genes, 12,031 edges, 346 regulatory edges / 350 directed pairs, 668 TF-promoter motif binding events, and full gene annotations), stored as static JSON files (2.26 MB total) so the app can run on GitHub Pages without a backend server.
  - Added a script (`tools/export_demo_bundle.js`) to generate `demo_data/` from Neo4j, plus a `.nojekyll` file for GitHub Pages.
  - Added a small `Web Demo` label at the top of the screen and a short notice when importing custom files in demo mode.
- **Data Adapter (`app/api.js`):**
  - Moved all backend requests into a single `window.RICE2NET_API` file.
  - Automatically switches to static demo mode when hosted on `*.github.io` or when `?demo=1` is in the URL, while keeping normal HTTP server mode everywhere else.
- **Drag-and-Drop File Import:**
  - Users can now drag and drop `.json` layout files and `.tsv`, `.csv`, or `.txt` edge files directly onto the canvas to load them.
- **Edge `Sign` Attribute (`+` / `-`):**
  - Added support for positive (`+`) and negative (`-`) edge signs when loading from Neo4j, importing or exporting TSV/JSON files, hovering edges, viewing edge details, and viewing the connections list in node details.
- **Batched Server Endpoints (`server/server.js`):**
  - Added `POST /api/network/nodes/batch` to fetch metadata for many genes in one request (looking up by RAP ID first, then falling back to MSU ID, symbol, or identifier).
  - Added `POST /api/network/edges/binds` to fetch motif binding data for multiple edges in one request.
- **Local D3 Copy:**
  - Bundled D3.js v7.9.2 locally in `vendor/d3.v7.min.js` instead of loading it from a CDN.

### Changed
- **Updated Global Network in Neo4j:**
  - Replaced the old coexpression edges and node positions in Neo4j with the new global network (21,167 connected genes and 824,461 signed `INTERACTS_WITH` edges: 788,173 `+` and 36,288 `-`; 162,736 total nodes and 23,211,967 total edges).
- **Updated Documentation and Plots:**
  - Updated `README.md`, `homepage.html`, `homepage_styles.css`, and the evaluation plots (`figures/violin_half.png`, `figures/sat_auroc.png`) with the new network evaluation results (GO: 1,788 terms, Macro AUROC 0.6649, Macro AUPR 0.0171; MapMan: 780 bins, Macro AUROC 0.7094, Macro AUPR 0.0043) and updated database counts.
- **Disabled Functional Clusters:**
  - Turned off the functional cluster UI and requests using a `CLUSTERS_ENABLED = false` flag in `app/globals.js` so the code stays in place for when clusters are added back later.
  - Removed the 12 `Cluster` nodes and 11,259 `BELONGS_TO_CLUSTER` relationships from Neo4j, and added a note about this in `README.md` and `homepage.html`.
- **Faster Rendering and Lower Memory Use:**
  - Batched normal edge drawing into larger path chunks and skipped drawing edges and nodes that are outside the visible screen (`app/sim.js`).
  - Grouped nodes by style during rendering and removed per-node `ctx.save()` / `ctx.restore()` calls (`app/sim.js`).
  - Removed duplicate copies of the network stored at startup (`RAW_DATA.dbLinks` / cloned `RAW_DATA.dbNodes`) and cached the full adjacency list instead of rebuilding it on every filter, expand, or right-click (`app/data.js`, `app/filter.js`, `app/interactions.js`).
  - Replaced slow array searches (`nodes.find`) in `app/exporters.js`, `app/sim.js`, and `app/interactions.js` with `Map` lookups, and updated `Export Genes (.tsv)` to fetch gene metadata in batches instead of one request per gene.
  - Removed 6 unused duplicate functions from `app/core.js`.

### Fixed
- **IRP Score Filter:**
  - Fixed a bug where nodes and edges hidden by the IRP filter could still be hovered and clicked, by keeping only visible nodes in the quadtree and refreshing colors/visibility when the threshold changes.
  - Made the IRP slider wait 1 second after dragging stops on large networks so it no longer lags, while staying instant on small networks.
- **Large-Network Edge Hover and Click:**
  - Fixed hovering over an edge for 1 second on large networks so it highlights and opens edge details when clicked.
  - Fixed coordinate checks that treated `x === 0` or `y === 0` as missing coordinates.
- **Reverting Imported Networks:**
  - Clicking `✕` on an imported file now clears the canvas, shows a loading bar, and restores the database (or demo) network in place instead of reloading back to the homepage.
- **Target Explorer Search:**
  - Fixed gene search so it properly matches RAP-DB locus and transcript IDs, MSU IDs (with or without `LOC_`, isoform numbers, or multiple IDs), gene identifiers, and gene symbols (including symbols with semicolons like `HKT1;5` and optional `Os` prefixes).
- **Export and Import Fidelity:**
  - Fixed JSON and TSV export/import so gene labels keep using `identifier` instead of falling back to `symbol`, empty IRP scores stay empty instead of becoming `0`, weights of `0` are kept, `Directional` and `Sign` columns are handled properly, headered TSVs without a `Weight` column import cleanly, and regulation/motif lookups work on MSU-ID imported networks.
- **Neo4j Degree Numbers:**
  - Fixed Neo4j integer conversion for `n.deg` in `server/server.js` so degrees are returned as normal JSON numbers.
- **Dark Theme Consistency:**
  - Kept the sidebar and toolbar dark when Light Mode is turned on for the canvas.

---

## [1.0.0]

- Initial release of Rice2Net.
