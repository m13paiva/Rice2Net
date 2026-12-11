<div align="justify">

<img src="figures/rice2net_logo_w_background.png" alt="Rice2Net Logo" width="100%"/>

<p align="center">
  <a href="https://github.com/m13paiva/Rice2Net/tree/main">
    <img src="https://img.shields.io/badge/Web_App_(main_branch)-1e88e5?style=for-the-badge&logo=github&logoColor=white" alt="Go to Web App (main branch)" height="44">
  </a>
  &nbsp;
  <a href="https://m13paiva.github.io/Rice2Net/">
    <img src="https://img.shields.io/badge/Try_Live_Web_Demo-555555?style=for-the-badge" alt="Try Live Web Demo" height="44">
  </a>
</p>

## About Rice2Net Desktop

**Rice2Net Desktop** is a standalone, 100% offline cross-platform desktop application for the visualization, exploration, and analysis of the rice (*Oryza sativa*) gene regulatory network (GRN), coexpression topology, and functional annotations.

Originally designed as a web application backed by a Neo4j graph database (see the **[Web App (`main` branch)](https://github.com/m13paiva/Rice2Net/tree/main)**), Rice2Net Desktop packages the complete platform into a native desktop app powered by **Tauri v2** and an embedded **Rust + SQLite** engine—requiring no Neo4j server, Node.js runtime, or internet connection to run.

### Offline Data Pack Architecture

| Data Pack | Packaging | Compressed / On Disk | Contents |
| --- | --- | ---: | --- |
| **Core Annotations & ORA** (`rice_metadata.db`) | Bundled with installer | 65.6 MB | All 46,036 rice genes, multi-format aliases (RAP, MSU, symbols, TF IDs), GO/MapMan/KEGG/UniProt/TF metadata, and pre-propagated ORA index (`14,776` terms, `390,862` links) |
| **Promoter-Binding Motifs** (`rice_motifs.db.gz`) | Bundled with installer *(auto-unpacked once on first launch)* | 193.4 MB → 690.6 MB | `501` TF motifs with `PWM` matrices, `984` `HAS_MOTIF` links, and `11,583,032` FIMO promoter-binding occurrences across PlantTFDB, JASPAR Core, JASPAR Unvalidated, and CIS-BP |
| **Reference Coexpression Network & Clusters** (`rice_coexpression.db.gz`) | Optional extra pack *(in-app **Data Packs** download or offline `.db.gz` import)* | 53.7 MB → 89.9 MB | `21,169` connected genes with precomputed global coordinates, `1,556,409` signed `z ≥ 1.0` coexpression edges, `14` curated functional clusters, `19,547` cluster memberships, and `2,270` precomputed `ENRICHED_IN` ORA terms |

## Installation

Download the installer for your operating system from the [GitHub Releases](https://github.com/m13paiva/Rice2Net/releases) page:

* **Linux (Ubuntu / Debian):** Install the `.deb` package (`sudo apt install ./Rice2Net_2.1.0_amd64.deb`) or run the `.AppImage` (`chmod +x Rice2Net_*.AppImage && ./Rice2Net_*.AppImage`).
* **Windows (10 / 11):** Run the `.exe` (NSIS) or `.msi` installer.
  * *Unsigned installer note:* If Windows SmartScreen displays *"Windows protected your PC"*, click **More info → Run anyway**.
* **macOS (Apple Silicon `aarch64` & Intel `x86_64`):** Open the `.dmg` image and drag **Rice2Net** into `/Applications`.
  * *Unsigned app note:* If macOS Gatekeeper blocks the first launch, right-click **Rice2Net.app → Open**, or run `xattr -cr /Applications/Rice2Net.app` once in Terminal.

## Usage

Rice2Net Desktop provides an interactive canvas paired with a control panel. On startup, the application opens on a lightweight empty canvas presenting a start menu with live offline pack status:

* **Without the optional Coexpression pack:** Quick-start options include **Open Sample Network** (explores the bundled 1,223-gene offline sample network immediately), **Filter Subnetwork** (filters an open sample or imported network, or opens **Data Packs** to install the reference network), **Import Network** (load custom JSON layouts or TSV/CSV edge tables with full 46k-gene offline annotations, ORA, and promoter motifs, or drag & drop directly onto the canvas), and **Install Reference Coexpression Pack / Manage Packs**.
* **With the optional Coexpression pack installed:** Quick-start options include **Show Global Network** (loads the full 21,169-gene, 1.55M-edge reference network and its 14 precomputed functional clusters), **Filter Subnetwork** (queries target subnetworks directly from local SQLite on demand), **Import Network**, and **Manage Offline Data Packs**.

Once a network is displayed, navigate with Pan, Select, and Auto-Fit controls in the top-left toolbar alongside **Clear Canvas** to return cleanly to the start menu. All native Save and Import dialogs default to your **Desktop** on first use and remember the last directory used across sessions.

<details><summary><b>Target Explorer</b></summary>

The **Target Explorer** (collapsed by default on startup) allows users to isolate subnetworks based on a list of genes. When the optional coexpression pack is installed and the global network is not loaded in memory, subnetwork filtering and node expansion query the local SQLite database directly on demand; when exploring the bundled sample network, the global network, or an imported network, they execute in memory.

* **Target Input:** Users input gene queries (RAP-DB IDs, MSU IDs, gene identifiers, or symbols) manually or via a `.txt` file upload.
* **Z-Score Threshold:** Dynamically displayed whenever the active network (or reference database metadata) contains edge `z_score` values (automatically hidden when absent). Bounds adapt to the active network's minimum and maximum `z_score` with a default threshold of `1.00`. Subnetwork extraction (`Filter Subnetwork`) and node expansion operate strictly over edges with `z_score` greater than or equal to the current slider value.
* **Search Depth:** Determines how many topological steps (edges) away from the target genes the network traverses to pull in neighboring nodes.
* **Prune Dead Ends:** Removes "leaf" nodes (degree 1) from the filtered subnetwork, retaining the interconnected core.
* **Connect Neighbors:** Controls whether edges between retrieved neighbors (and existing canvas nodes during expansion) are included, or whether edges radiate strictly from target/parent nodes.
* **Graph Manipulation:** While in **Select** mode, right-clicking a node reveals manipulation options:
  * **Expand:** Fetches and renders missing 1st-degree neighbors (and optional cross-edges) at the active Z-Score threshold.
  * **Contract:** Removes leaf nodes attached to the selected node.
  * **Pop:** Deletes the selected node from the visualization (returning to the start menu if the last node is removed).

</details>

<details><summary><b>Analyze</b></summary>

The **Analyze** panel runs 100% offline analyses strictly on the currently visible nodes and edges displayed on the canvas.

* **Community Discovery:** Partitions the visible graph using two-level undirected **Infomap** (`@mapequation/infomap` WebAssembly) and evaluates **ORA (Over-Representation Analysis)** via native Rust exact upper-tail Hypergeometric tests with per-source Benjamini–Hochberg FDR across **GO:BP**, **GO:MF**, **GO:CC** (true-path `IS_A`/`PART_OF` DAG propagation), **MapMan**, and **KEGG**.
  * **Parameters:** Configure **Markov Time** (default `1`), **Background Gene Set** (*All genes in global network*, *All genes in rice genome*, or *Custom list*), **Background Gene Scope** (*Only annotated* or *All genes*), and **Adjusted p-value Threshold** (default `0.05`).
  * **Interactive Cluster Management & ORA Report:** Toggle/recolor clusters in the legend or open the **ORA Report** modal to rename, merge, or delete clusters, filter by annotation source, sort across up to 3 parameters, inspect horizontal **Fold** bar plots, click `X`/`Y` overlap counts for searchable gene lists, and export TSV reports.
* **Promoter-Binding Motifs:** Searches TF–promoter regulatory relationships across currently visible edges using selectable motif sources (**PlantTFDB**, **JASPAR Core**, **JASPAR Unvalidated**, and **CIS-BP**) against the local `rice_motifs.db` SQLite pack.
  * Displays directional regulatory arrows and adds **Regulation** to the Edge Legend for instant toggling.
  * **Export Binding Events (.tsv):** Batch-exports `promoter_binding_events.tsv` with full motif binding coordinates, p/q-values, occurrences, and JSON `[A, C, G, T]` PWMs.
  * **Edge Details & Motif Sequence Logos:** Clicking any regulatory edge in Select mode displays source-filtered binding events with inline vector SVG DNA sequence logos computed from `Motif.pwm`, enlarged consensus/bit previews, **Download Logo (.svg)** / **Download PWM (.tsv)**, and per-edge `.tsv` export.

</details>

<details><summary><b>Layout</b></summary>

The **Layout** panel provides control over Canvas rendering and the D3.js force simulation engine.

* **Visual Settings:** Light/Dark theme toggle (persisted across desktop launches), base node size, degree-based node scaling, edge width, and edge opacity.
* **Physics Settings:** Link Length, Repulsion, Collision Radius, and Compression (radial pull toward center).
* **Recalculate Layout:** Reignites the physics simulation to untangle topological structures after filtering or manipulation.

</details>

<details><summary><b>Export</b></summary>

All exports open a native OS **Save As** dialog (defaulting to Desktop on first use and remembering the latest save folder).

* **Locus ID Format:** Switch exported gene IDs between RAP-DB and MSU formatting.
* **Export Image (.png):** High-resolution snapshot of the canvas and active node/cluster legends (with optional *"Show all edges"* toggle).
* **Export Edges (.tsv):** Visible links with weights, Z-scores, directionality, interaction signs (`+`/`-`), and active cluster metadata.
* **Export Layout (.json):** Restorable coordinates (`x`, `y`), metadata, and active cluster definitions.
* **Export Genes (.tsv):** Visible genes with flattened cluster, symbol, TF family, GO, KEGG, MapMan, and UniProt metadata columns.

</details>

<details><summary><b>Import</b></summary>

Load custom networks or restore saved application states via native file picker (Desktop-first + last-used folder memory) or drag-and-drop onto the canvas, overriding the default topology while resolving all 46,036 rice gene types, aliases, annotations, ORA terms, and promoter motifs offline.

* **Load Layout JSON:** Restores exported `.json` layouts without recalculating physics, automatically re-running offline ORA on saved clusters.
* **Load Edges TSV:** Builds topology from `.tsv`/`.csv`/`.txt` edge lists, resolves gene types offline, computes layout, adapts Z-Score bounds, and restores clusters if present.
* **Imported Start Menu & Clear Imports:** Clearing the canvas from an imported network opens a dedicated Imported Network start menu with **Clear Imports** to return cleanly to the main start menu.

</details>

## Data

<details><summary><b>Annotation Sources (Bundled — <code>rice_metadata.db</code>)</b></summary>

Rice2Net integrates annotations across all 46,036 rice genes directly inside the bundled SQLite database:

* **Gene Identifiers:** **RAP-DB** and **MSU** locus IDs, gene symbols, GenBank identifiers, and TF transcript IDs.
* **Gene Ontology (GO):** Biological Process, Molecular Function, and Cellular Component terms mapped to EBI QuickGO URLs, with GO DAG (`IS_A` / `PART_OF`) relationships pre-propagated in the local SQLite ORA index.
* **MapMan:** Hierarchical ontology bin codes (`SUBCATEGORY_OF` propagated, excluding bin `35: not assigned`).
* **KEGG:** Mapped pathway codes, descriptions, and interactive pathway viewer links.
* **UniProt:** Cross-referenced protein entries, reviewed status, protein names, and aliases.
* **Transcription Factor Databases:** **PlantTFDB** (TFs) and **iTAK v1.8** (Predicted TFs and Predicted TRs).

</details>

<details><summary><b>TF-Promoter Binding (Bundled — <code>rice_motifs.db.gz</code>)</b></summary>

Motif references are sourced from **PlantTFDB**, **JASPAR Core**, **JASPAR Unvalidated**, and **CIS-BP** (`501` motifs with full Position Weight Matrices, `984` `HAS_MOTIF` TF links, and `11,583,032` FIMO promoter-binding occurrences scanned across 2,000 bp upstream promoter windows extracted with **bedtools**).

</details>

<details><summary><b>Coexpression & Network Performance (Optional Pack — <code>rice_coexpression.db.gz</code>)</b></summary>

The optional reference coexpression pack integrates 1,402 photosynthetic-tissue RNA-seq samples across 50 NCBI SRA BioProjects (IRGSP-1.0), reconstructed using the **Seidr** six-algorithm ensemble (Pearson, Spearman, PCOR, GENIE3, CLR, ARACNE; Inverse Rank Product aggregation; backbone pruned at `z ≥ 1.0`, yielding `21,169` connected genes and `1,556,409` signed edges: `1,447,263 +` / `109,146 -`) plus 14 curated functional clusters (`19,547` genes, `2,270` precomputed `ENRICHED_IN` ORA terms).

<p align="center">
  <img src="figures/dataset_comp.png" alt="Overview of the transcriptomic dataset composition across 1402 curated samples." width="85%">
</p>

| Annotation Source | Evaluated Terms / Bins | Macro AUROC | Median AUROC (SD) | AUROC IQR | AUROC Range (Min–Max) | Micro AUROC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Gene Ontology (GO)** | 1,788 | 0.6949 | 0.6880 (0.1137) | 0.6214–0.7640 | 0.4401–0.9971 | 0.8314 |
| **MapMan** | 780 | 0.7440 | 0.7488 (0.1197) | 0.6632–0.8219 | 0.4644–0.9991 | 0.7905 |

<p align="center">
  <img src="figures/violin_half.png" alt="Distributional variance of macro-averaged AUROC" width="49%">
  <img src="figures/sat_auroc.png" alt="Network performance saturation analysis." width="49%">
</p>

| Cluster | Assigned Genes | Significant ORA Terms |
| --- | ---: | ---: |
| **C1 - Cell Wall & Cell Division** | 3,228 | 367 |
| **C2 - Immunity & Defense** | 4,622 | 206 |
| **C3 - Developmental Transcription** | 1,486 | 40 |
| **C4 - Solute Transport** | 1,808 | 86 |
| **C5 - Ribosome & Translation** | 1,289 | 397 |
| **C6 - Photosynthesis & Plastid** | 1,453 | 319 |
| **C7 - Chromatin & Nuclear RNA** | 1,136 | 231 |
| **C8 - Hormone & Stress Signaling** | 1,332 | 83 |
| **C9 - Starvation & Catabolism** | 804 | 30 |
| **C10 - Circadian & Plastid Splicing** | 752 | 10 |
| **C11 - Protein Folding & Chaperones** | 515 | 87 |
| **C12 - Mitochondrial Respiration** | 510 | 198 |
| **C13 - Golgi & Central Metabolism** | 351 | 182 |
| **C14 - Flower Development** | 261 | 34 |

</details>

## Desktop Architecture & Building From Source

Rice2Net Desktop wraps the shared HTML5 Canvas / vanilla JavaScript frontend (`app/`) inside a **Tauri v2** native shell (`src-tauri/`) with a zero-server **Rust + SQLite (`rusqlite`)** backend:

* **Rust Backend (`src-tauri/src/`):**
  * `catalog.rs` — Startup-loaded 46,036-gene catalog, multi-format alias normalization, single & batch metadata hydration.
  * `motifs.rs` — 501 motifs with PWMs, TF links, 4-source regulation checking, and single/batch promoter-binding queries.
  * `coexpression.rs` — Optional reference network metadata, compact integer-indexed global topology (`compact-v1`), on-demand BFS subnetwork extraction, node expansion, neighbor counts, and 14 precomputed clusters + `ENRICHED_IN` terms.
  * `ora.rs` — Exact Lanczos log-gamma upper-tail Hypergeometric PMF + per-namespace Benjamini–Hochberg FDR (`GO:BP`, `GO:MF`, `GO:CC`, `MapMan`, `KEGG`), verified to `< 1e-9` parity with Neo4j/Node.js ORA.
  * `packs.rs` & `db.rs` — Schema v2.0.0 validation, first-launch background extraction of bundled `rice_motifs.db.gz`, streaming HTTPS pack download, offline `.db`/`.db.gz` import, hot-attach/detach, and SHA-256 verification.
  * `io.rs` — Cross-platform Desktop-first persistent Save/Import native OS dialogs (`tauri-plugin-dialog`) and external browser links (`tauri-plugin-opener`).
* **Frontend Desktop Layer (`app/api.js`, `app/desktop.js`, `app/sim.js`):**
  * Auto-detects the Tauri v2 runtime (`window.__TAURI__`), runs Infomap WebAssembly (`vendor/infomap.umd.js`) for community partitioning, manages the Data Packs modal & progress toasts, and renders up to 1.55M edges smoothly via a progressive GPU-safe offscreen edge layer.

<details><summary><b>Local Development & Build Commands</b></summary>

```bash
# 1. Install JS dependencies (includes @tauri-apps/cli)
npm install

# 2. Export SQLite packs from a running Neo4j instance (or place prebuilt packs into desktop_data/)
python3 tools/export_neo4j_to_sqlite.py --output-dir desktop_data --compress

# 3. Verify 100% Neo4j == SQLite parity (optional)
python3 tools/verify_sqlite_parity.py --sqlite-dir desktop_data

# 4. Run Rust backend integration tests
cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture

# 5. Launch desktop dev mode or build native OS installers
npm run desktop:dev
npm run desktop:build
```

</details>

## Team

* **Manuel Almeida** (Lead Developer): manuel.p.almeida13@gmail.com
* **Henrique Niza** (Backend & Security Developer): henrique.niza@itqb.unl.pt
* **Tomás Gil** (Rice2Net Logo Design): tmslongle@gmail.com
* **Pedro Barros, Ph.D.** (Thesis Supervisor): pbarros@itqb.unl.pt
* **Tiago Lourenço, Ph.D.** (Thesis Co-Supervisor): tsantos@itqb.unl.pt
* **M. Margarida Oliveira, Ph.D.** (Lab Director): mmolive@itqb.unl.pt

## Acknowledgements & Funding

### Acknowledgements
We acknowledge the GPlantS lab at ITQB for their support throughout this project, and the Master in Computational Biology and Bioinformatics program from NOVA FCT.

### Funding
This work was supported by FCT - Fundação para a Ciência e a Tecnologia, I.P., through:
* Rice2B project (2022.02916.PTDC, DOI: 10.54499/2022.02916.PTDC)
* Green-it Bioresources for Sustainability R&D Unit (UID/04551/2025, DOI: 10.54499/UID/04551/2025; UID/PRR/04551/2025, DOI: 10.54499/UID/PRR/04551/2025)
* LS4FUTURE Associated Laboratory (LA/P/0087/2020, DOI: 10.54499/LA/P/0087/2020)

</div>
