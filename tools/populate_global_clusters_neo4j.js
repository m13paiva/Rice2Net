#!/usr/bin/env node
/**
 * populate_global_clusters_neo4j.js
 *
 * Populates the 14 curated global network functional clusters into Neo4j directly
 * from the curated layout export (global.json) and ORA table (community_discovery_ora_global_curated.tsv):
 *   - (:Cluster { id, name, color, order, size, markov_time, pval_threshold, background_mode, annotated_only })
 *   - (:Gene)-[:BELONGS_TO_CLUSTER]->(:Cluster)
 *   - (:Cluster)-[:ENRICHED_IN { source, overlap, query_size, term_size, background_size, fold, p_value, p_adj }]->(term)
 *     pointing directly to existing :GOTerm, :MapMan, and :Pathway nodes for instant app startup.
 *
 * Usage:
 *   node tools/populate_global_clusters_neo4j.js [global_json_path] [ora_tsv_path]
 */

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");

const serverDir = path.resolve(__dirname, "..", "server");
const serverRequire = createRequire(path.join(serverDir, "package.json"));
serverRequire("dotenv").config({ path: path.join(serverDir, ".env") });
const neo4j = serverRequire("neo4j-driver");

const GLOBAL_JSON_PATH =
  process.argv[2] ||
  process.env.GLOBAL_JSON_PATH ||
  "/home/m13paiva/Desktop/final_nets/global.json";
const ORA_TSV_PATH =
  process.argv[3] ||
  process.env.ORA_TSV_PATH ||
  "/home/m13paiva/Desktop/ORA/community_discovery_ora_global_curated.tsv";

function parseOraTsv(tsvPath) {
  if (!fs.existsSync(tsvPath)) {
    throw new Error(`ORA TSV file not found: ${tsvPath}`);
  }
  const lines = fs.readFileSync(tsvPath, "utf8").trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error(`ORA TSV file has no data rows: ${tsvPath}`);
  }
  const header = lines[0].split("\t");
  const byCid = new Map();

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    const row = Object.fromEntries(header.map((h, idx) => [h, cols[idx]]));
    const cid = String(row.Cluster_ID || "").trim();
    if (!cid) continue;

    if (!byCid.has(cid)) {
      byCid.set(cid, {
        name: String(row.Cluster_Name || "").trim(),
        size: parseInt(row.Cluster_Size, 10),
        terms: [],
        overlapGenes: new Set(),
      });
    }

    const entry = byCid.get(cid);
    const overlap = parseInt(row.Overlap, 10);
    const querySize = parseInt(row.Query_Size, 10);
    const termSize = parseInt(row.Term_Size, 10);
    const backgroundSize = parseInt(row.Background_Size, 10);
    const pValue = Number(row.P_Value);
    const pAdj = Number(row.P_Adjusted_BH);
    const foldEnrichment = Number(row.Fold);

    if (
      !Number.isFinite(overlap) ||
      !Number.isFinite(querySize) ||
      !Number.isFinite(termSize) ||
      !Number.isFinite(backgroundSize) ||
      !Number.isFinite(pValue) ||
      !Number.isFinite(pAdj) ||
      !Number.isFinite(foldEnrichment)
    ) {
      throw new Error(`Invalid numeric ORA value on TSV line ${i + 1} (${cid} / ${row.Term_ID})`);
    }

    entry.terms.push({
      source: String(row.Source || "").trim(),
      termId: String(row.Term_ID || "").trim(),
      termName: String(row.Term_Name || "").trim(),
      overlap,
      querySize,
      termSize,
      backgroundSize,
      pValue,
      pAdj,
      foldEnrichment,
    });

    (row.Overlap_Genes || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((g) => entry.overlapGenes.add(g));
  }

  return byCid;
}

function loadCuratedClusters(jsonPath, tsvPath) {
  if (!fs.existsSync(jsonPath)) {
    throw new Error(`Global network JSON file not found: ${jsonPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  const clusterBlock = raw && raw.clusters;
  if (!clusterBlock || !Array.isArray(clusterBlock.items) || clusterBlock.items.length === 0) {
    throw new Error(`No clusters.items array found in ${jsonPath}`);
  }

  const meta = {
    markovTime:
      clusterBlock.markovTime !== undefined && clusterBlock.markovTime !== null
        ? Number(clusterBlock.markovTime)
        : 1,
    pvalThreshold:
      clusterBlock.pvalThreshold !== undefined && clusterBlock.pvalThreshold !== null
        ? Number(clusterBlock.pvalThreshold)
        : 0.05,
    backgroundMode: String(clusterBlock.backgroundMode || "network"),
    annotatedOnly: clusterBlock.annotatedOnly !== false,
  };

  const tsvByCid = parseOraTsv(tsvPath);
  const seenIds = new Set();

  const preparedClusters = clusterBlock.items.map((item, idx) => {
    const id = String(item.id || "").trim();
    const name = String(item.name || "").trim();
    const color = String(item.color || "").trim();
    const genes = Array.from(new Set((item.genes || []).map((g) => String(g).trim()).filter(Boolean)));

    if (!id || !name || !color) {
      throw new Error(`Cluster at index ${idx} is missing id, name, or color.`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate cluster id in JSON: ${id}`);
    }
    seenIds.add(id);

    const tsvEntry = tsvByCid.get(id);
    if (!tsvEntry) {
      throw new Error(`Cluster ${id} ("${name}") not found in curated ORA TSV.`);
    }
    if (tsvEntry.name !== name) {
      throw new Error(`Cluster name mismatch for ${id}: JSON "${name}" vs TSV "${tsvEntry.name}"`);
    }
    if (tsvEntry.size !== genes.length) {
      throw new Error(
        `Cluster size mismatch for ${id}: JSON ${genes.length} unique genes vs TSV ${tsvEntry.size}`
      );
    }

    const geneSet = new Set(genes);
    for (const og of tsvEntry.overlapGenes) {
      if (!geneSet.has(og)) {
        throw new Error(`Overlap gene ${og} from TSV is missing from JSON gene list of ${id}`);
      }
    }

    return {
      id,
      order: idx + 1,
      name,
      color,
      size: genes.length,
      genes,
      terms: tsvEntry.terms,
    };
  });

  if (tsvByCid.size !== preparedClusters.length) {
    const extra = [...tsvByCid.keys()].filter((cid) => !seenIds.has(cid));
    throw new Error(`Curated ORA TSV contains extra Cluster_IDs not in JSON: ${extra.join(", ")}`);
  }

  return { meta, preparedClusters };
}

async function main() {
  console.log(`Loading curated clusters from:\n  JSON: ${GLOBAL_JSON_PATH}\n  TSV:  ${ORA_TSV_PATH}`);
  const { meta, preparedClusters } = loadCuratedClusters(GLOBAL_JSON_PATH, ORA_TSV_PATH);
  console.log(
    `Validated ${preparedClusters.length} clusters (mt=${meta.markovTime}, FDR<=${meta.pvalThreshold}, bg=${meta.backgroundMode}, annotatedOnly=${meta.annotatedOnly}) 100% between JSON and TSV.`
  );

  const driver = neo4j.driver(
    process.env.NEO4J_URI || "bolt://127.0.0.1:7687",
    neo4j.auth.basic(
      process.env.NEO4J_USER || "neo4j",
      process.env.NEO4J_PASSWORD || "neo4j123"
    )
  );

  const writeSession = driver.session({ defaultAccessMode: neo4j.session.WRITE });
  try {
    // 1. Clean existing Cluster nodes
    await writeSession.run("MATCH (c:Cluster) DETACH DELETE c");

    // Ensure unique constraint on Cluster(id)
    await writeSession.run(
      "CREATE CONSTRAINT cluster_id_unique IF NOT EXISTS FOR (c:Cluster) REQUIRE c.id IS UNIQUE"
    );

    // 2. Create Cluster nodes, gene memberships, and ENRICHED_IN edges
    let totalGeneEdges = 0;
    let totalOraEdges = 0;
    const expectedGenes = preparedClusters.reduce((acc, c) => acc + c.genes.length, 0);
    const expectedOra = preparedClusters.reduce((acc, c) => acc + c.terms.length, 0);

    for (const c of preparedClusters) {
      await writeSession.run(
        `
        CREATE (c:Cluster {
          id: $id,
          name: $name,
          color: $color,
          order: $order,
          size: $size,
          markov_time: $markovTime,
          pval_threshold: $pvalThreshold,
          background_mode: $backgroundMode,
          annotated_only: $annotatedOnly
        })
        `,
        {
          id: c.id,
          name: c.name,
          color: c.color,
          order: neo4j.int(c.order),
          size: neo4j.int(c.size),
          markovTime: meta.markovTime,
          pvalThreshold: meta.pvalThreshold,
          backgroundMode: meta.backgroundMode,
          annotatedOnly: meta.annotatedOnly,
        }
      );

      // Batch BELONGS_TO_CLUSTER edges
      let clusterGeneEdges = 0;
      const GENE_BATCH = 2000;
      for (let i = 0; i < c.genes.length; i += GENE_BATCH) {
        const chunk = c.genes.slice(i, i + GENE_BATCH);
        const res = await writeSession.run(
          `
          MATCH (c:Cluster {id: $cid})
          UNWIND $geneIds AS gid
          MATCH (g:Gene {id: gid})
          CREATE (g)-[:BELONGS_TO_CLUSTER]->(c)
          RETURN count(*) AS created
          `,
          { cid: c.id, geneIds: chunk }
        );
        clusterGeneEdges += res.records[0].get("created").toNumber();
      }
      totalGeneEdges += clusterGeneEdges;
      if (clusterGeneEdges !== c.genes.length) {
        throw new Error(
          `Gene edge count mismatch on ${c.id}: created ${clusterGeneEdges} vs expected ${c.genes.length}`
        );
      }

      // Split ORA terms by target Neo4j label
      const goTerms = [];
      const mmTerms = [];
      const keggTerms = [];

      for (const t of c.terms) {
        const row = {
          termId: t.termId,
          source: t.source,
          overlap: neo4j.int(t.overlap),
          query_size: neo4j.int(t.querySize),
          term_size: neo4j.int(t.termSize),
          background_size: neo4j.int(t.backgroundSize),
          fold: Number(t.foldEnrichment),
          p_value: Number(t.pValue),
          p_adj: Number(t.pAdj),
        };
        if (t.source.startsWith("GO:")) goTerms.push(row);
        else if (t.source === "MapMan") mmTerms.push(row);
        else if (t.source === "KEGG") keggTerms.push(row);
        else {
          throw new Error(`Unsupported ORA source "${t.source}" on ${c.id} / ${t.termId}`);
        }
      }

      let clusterOraEdges = 0;

      if (goTerms.length > 0) {
        const r = await writeSession.run(
          `
          MATCH (c:Cluster {id: $cid})
          UNWIND $rows AS row
          MATCH (t:GOTerm {id: row.termId})
          CREATE (c)-[:ENRICHED_IN {
            source: row.source,
            overlap: row.overlap,
            query_size: row.query_size,
            term_size: row.term_size,
            background_size: row.background_size,
            fold: row.fold,
            p_value: row.p_value,
            p_adj: row.p_adj
          }]->(t)
          RETURN count(*) AS created
          `,
          { cid: c.id, rows: goTerms }
        );
        clusterOraEdges += r.records[0].get("created").toNumber();
      }

      if (mmTerms.length > 0) {
        const r = await writeSession.run(
          `
          MATCH (c:Cluster {id: $cid})
          UNWIND $rows AS row
          MATCH (t:MapMan {bincode: row.termId})
          CREATE (c)-[:ENRICHED_IN {
            source: row.source,
            overlap: row.overlap,
            query_size: row.query_size,
            term_size: row.term_size,
            background_size: row.background_size,
            fold: row.fold,
            p_value: row.p_value,
            p_adj: row.p_adj
          }]->(t)
          RETURN count(*) AS created
          `,
          { cid: c.id, rows: mmTerms }
        );
        clusterOraEdges += r.records[0].get("created").toNumber();
      }

      if (keggTerms.length > 0) {
        const r = await writeSession.run(
          `
          MATCH (c:Cluster {id: $cid})
          UNWIND $rows AS row
          MATCH (t:Pathway {id: row.termId})
          CREATE (c)-[:ENRICHED_IN {
            source: row.source,
            overlap: row.overlap,
            query_size: row.query_size,
            term_size: row.term_size,
            background_size: row.background_size,
            fold: row.fold,
            p_value: row.p_value,
            p_adj: row.p_adj
          }]->(t)
          RETURN count(*) AS created
          `,
          { cid: c.id, rows: keggTerms }
        );
        clusterOraEdges += r.records[0].get("created").toNumber();
      }

      totalOraEdges += clusterOraEdges;
      if (clusterOraEdges !== c.terms.length) {
        throw new Error(
          `ORA edge count mismatch on ${c.id}: created ${clusterOraEdges} vs expected ${c.terms.length}`
        );
      }

      console.log(
        `  Stored [${c.order}] ${c.id} "${c.name}" (${c.color}): ${clusterGeneEdges} genes, ${clusterOraEdges} ENRICHED_IN edges`
      );
    }

    console.log(
      `Done! Stored ${preparedClusters.length} clusters, ${totalGeneEdges}/${expectedGenes} BELONGS_TO_CLUSTER edges, ${totalOraEdges}/${expectedOra} ENRICHED_IN edges.`
    );
  } finally {
    await writeSession.close();
    await driver.close();
  }
}

main().catch((err) => {
  console.error("Failed to populate global clusters:", err);
  process.exit(1);
});
