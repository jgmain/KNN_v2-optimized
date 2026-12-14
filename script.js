// Global variables
let cy;
let currentData = null;
let currentHeaders = null; // column headers/features
let currentRowLabels = null; // row IDs from first column (when headers detected)
let currentAllRowLabels = null; // row IDs for all rows (including invalid rows)
let currentValidRowIndices = null; // mapping: clustered row index -> original row index
let currentOriginalRowCount = 0; // number of rows before filtering invalid rows
let lastClusterResult = null; // last clustering result from backend
let sheetResultData = null;   // [headers, ...rows] with Cluster column for download
let analysisChartInstance = null;  // Chart.js instance for cluster-wise analysis
let lastAnalysisResult = null;      // { columnHeader, op, clusterKeys, stats } for export
/** @type {any|null} Chart.js — one line chart comparing all clusters over features */
let clusterComparisonChartInstance = null;
let edgesVisible = true;
let labelsVisible = true;

// Color palette for clusters
const clusterColors = [
    '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7',
    '#DDA0DD', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E9',
    '#F8C471', '#82E0AA', '#F1948A', '#85C1E9', '#D7BDE2'
];

// Shared Cytoscape COSE layout options — used for initial layout, new results, and drag-release.
const COSE_LAYOUT_OPTS = {
    name: 'cose',
    idealEdgeLength: 100,
    nodeOverlap: 20,
    refresh: 20,
    fit: true,
    padding: 30,
    randomize: false,
    componentSpacing: 100,
    nodeRepulsion: 400000,
    edgeElasticity: 100,
    nestingFactor: 5,
    gravity: 80,
    numIter: 1000,
    initialTemp: 200,
    coolingFactor: 0.95,
    minTemp: 1.0
};

// Backend API base. Empty means same-origin (Flask serves the static files), which avoids CORS.
const API_BASE = '';

/**
 * Compute and memoize derived structures per cluster result.
 * Populates: _clusterCounts (Map cid→Array), _memberByCluster (Map cid→int),
 * _globalProp (Array), _idToCluster (Object rowId→cluster).
 */
function ensureClusterDerivatives(data) {
    if (!data || !Array.isArray(data.nodes)) return;
    if (!data._clusterCounts) {
        data._clusterCounts = getClusterPropertyCounts(data);
    }
    if (!data._memberByCluster) {
        const m = new Map();
        for (const n of data.nodes) m.set(n.cluster, (m.get(n.cluster) || 0) + 1);
        data._memberByCluster = m;
    }
    const nFeatures = (currentHeaders && currentData && currentData[0])
        ? Math.min(currentHeaders.length, currentData[0].length)
        : 0;
    if (data._globalPropFor !== nFeatures) {
        data._globalProp = computeGlobalFeatureProportions(nFeatures);
        data._globalPropFor = nFeatures;
    }
}

function getMemberCount(data, clusterId) {
    if (data && data._memberByCluster) return data._memberByCluster.get(clusterId) || 0;
    return data && Array.isArray(data.nodes)
        ? data.nodes.filter(n => n.cluster === clusterId).length
        : 0;
}

// Initialize the application
document.addEventListener('DOMContentLoaded', function() {
    initializeEventListeners();
    initializeCytoscape();
});

function initializeEventListeners() {
    // File upload handling
    const fileInput = document.getElementById('fileInput');
    const fileUpload = document.getElementById('fileUpload');
    const clusterBtn = document.getElementById('clusterBtn');
    const kInput = document.getElementById('kInput');
    const kInc = document.getElementById('kInc');
    const kDec = document.getElementById('kDec');
    const toggleEdges = document.getElementById('toggleEdges');
    const toggleLabels = document.getElementById('toggleLabels');
    const fileNameEl = document.getElementById('fileName');

    // File input change
    fileInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            showSelectedFileName(file.name);
            handleFile(file);
        }
    });

    // Drag and drop
    fileUpload.addEventListener('dragover', handleDragOver);
    fileUpload.addEventListener('dragleave', handleDragLeave);
    fileUpload.addEventListener('drop', (e) => {
        e.preventDefault();
        e.currentTarget.classList.remove('dragover');
        const files = e.dataTransfer.files;
        if (files.length > 0) {
            const file = files[0];
            showSelectedFileName(file.name);
            handleFile(file);
        }
    });
    fileUpload.addEventListener('click', () => fileInput.click());

    // K numeric input and step buttons
    const clampK = () => {
        let val = parseInt(kInput.value || '1', 10);
        if (Number.isNaN(val) || val < 1) val = 1;
        // optional upper bound when data is loaded
        if (currentData && val >= currentData.length) {
            val = Math.max(1, currentData.length - 1);
        }
        kInput.value = String(val);
    };

    kInput.addEventListener('input', clampK);
    kInc.addEventListener('click', () => { kInput.value = String((parseInt(kInput.value||'1',10)||1) + 1); clampK(); });
    kDec.addEventListener('click', () => { kInput.value = String(Math.max(1, (parseInt(kInput.value||'1',10)||1) - 1)); });

    // Cluster button
    clusterBtn.addEventListener('click', runClustering);

    // Toggle buttons
    toggleEdges.addEventListener('click', toggleEdgesVisibility);
    toggleLabels.addEventListener('click', toggleLabelsVisibility);

    // Export buttons
    const exportExcelBtn = document.getElementById('exportExcelBtn');
    const exportImageBtn = document.getElementById('exportImageBtn');
    if (exportExcelBtn) exportExcelBtn.addEventListener('click', exportExcel);
    if (exportImageBtn) exportImageBtn.addEventListener('click', exportImage);

    const exportFeatPng = document.getElementById('exportFeatureCompositionPngBtn');
    const exportFeatPng2x = document.getElementById('exportFeatureCompositionPng2xBtn');
    if (exportFeatPng) exportFeatPng.addEventListener('click', () => exportFeatureCompositionImage(1));
    if (exportFeatPng2x) exportFeatPng2x.addEventListener('click', () => exportFeatureCompositionImage(2));

    // Add cluster to sheet: upload and download
    const sheetUpload = document.getElementById('sheetUpload');
    const sheetFileInput = document.getElementById('sheetFileInput');
    if (sheetUpload && sheetFileInput) {
        sheetUpload.addEventListener('click', () => sheetFileInput.click());
        sheetFileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) handleSheetUpload(file);
        });
        sheetUpload.addEventListener('dragover', (e) => { e.preventDefault(); sheetUpload.style.borderColor = '#667eea'; });
        sheetUpload.addEventListener('dragleave', () => { sheetUpload.style.borderColor = ''; });
        sheetUpload.addEventListener('drop', (e) => {
            e.preventDefault();
            sheetUpload.style.borderColor = '';
            const file = e.dataTransfer.files[0];
            if (file && file.name.endsWith('.xlsx')) handleSheetUpload(file);
        });
    }
    const sheetDownloadBtn = document.getElementById('sheetDownloadBtn');
    if (sheetDownloadBtn) sheetDownloadBtn.addEventListener('click', downloadSheetWithCluster);

    // Cluster-wise analysis controls
    const analysisRunBtn = document.getElementById('analysisRunBtn');
    if (analysisRunBtn) analysisRunBtn.addEventListener('click', runClusterAnalysis);
    const analysisExportExcelBtn = document.getElementById('analysisExportExcelBtn');
    const analysisExportImageBtn = document.getElementById('analysisExportImageBtn');
    if (analysisExportExcelBtn) analysisExportExcelBtn.addEventListener('click', exportAnalysisExcel);
    if (analysisExportImageBtn) analysisExportImageBtn.addEventListener('click', exportAnalysisImage);

    // Keyboard: Space to fit graph
    document.addEventListener('keydown', function(e) {
        // Ignore if focused on input/textarea to not interfere with typing
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.isComposing) return;
        if (e.code === 'Space' || e.keyCode === 32) {
            e.preventDefault();
            fitGraphToView();
        }
    });
}

function initializeCytoscape() {
    cy = cytoscape({
        container: document.getElementById('cy'),
        elements: [],
        style: [
            {
                selector: 'node',
                style: {
                    'background-color': '#666',
                    'label': 'data(label)',
                    'text-valign': 'center',
                    'text-halign': 'center',
                    'color': 'white',
                    'font-size': '12px',
                    'font-weight': 'bold',
                    'width': '30px',
                    'height': '30px',
                    'border-width': 2,
                    'border-color': '#fff'
                }
            },
            {
                selector: 'edge',
                style: {
                    'width': 2,
                    'line-color': '#ccc',
                    'target-arrow-color': '#ccc',
                    'target-arrow-shape': 'none',
                    'curve-style': 'bezier',
                    'opacity': 0.6
                }
            },
            {
                selector: 'node:selected',
                style: {
                    'border-width': 4,
                    'border-color': '#FF6B6B'
                }
            }
        ],
        layout: { ...COSE_LAYOUT_OPTS }
    });

    // Add node click handler
    cy.on('tap', 'node', function(evt) {
        const node = evt.target;
        showNodePanel(node);
    });

    // Hide node info when clicking elsewhere
    cy.on('tap', function(evt) {
        if (evt.target === cy) {
            hideNodePanel();
        }
    });

    // After a node is dragged and released, re-run layout so it snaps back nicely
    cy.on('dragfree', 'node', function() {
        cy.layout({ ...COSE_LAYOUT_OPTS, numIter: 500 }).run();
    });

    // Ensure initial label visibility reflects current toggle
    updateLabelVisibility();
}

function handleDragOver(e) {
    e.preventDefault();
    e.currentTarget.classList.add('dragover');
}

function handleDragLeave(e) {
    e.preventDefault();
    e.currentTarget.classList.remove('dragover');
}

function showSelectedFileName(name) {
    const fileNameEl = document.getElementById('fileName');
    if (!fileNameEl) return;
    fileNameEl.textContent = `Selected file: ${name}`;
    fileNameEl.style.display = 'block';
}

function handleFile(file) {
    if (!file.name.endsWith('.xlsx')) {
        showStatus('Please select an Excel file (.xlsx)', 'error');
        return;
    }

    showStatus('Reading file...', 'loading');

    const reader = new FileReader();
    reader.onload = function(e) {
        try {
            const data = new Uint8Array(e.target.result);
            const workbook = XLSX.read(data, { type: 'array' });
            
            // Get the first worksheet
            const worksheet = workbook.Sheets[workbook.SheetNames[0]];
            const jsonData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
            
            // Convert to 2D array and filter out empty rows
            let matrix = jsonData.filter(row => row.length > 0);
            
            if (matrix.length === 0) {
                showStatus('The Excel file appears to be empty', 'error');
                return;
            }

            // Check if first row contains headers (non-numeric values)
            const firstRow = matrix[0];
            const hasHeaders = firstRow.some(cell => 
                cell !== 0 && cell !== 1 && cell !== '0' && cell !== '1' && 
                cell !== null && cell !== undefined && cell !== ''
            );
            
            // If headers detected, remove first row and first column (assuming first column is IDs)
            if (hasHeaders) {
                // Save feature headers from columns after the ID
                currentHeaders = firstRow.slice(1);
                // Save original row labels from first column (after header row)
                currentRowLabels = matrix.slice(1).map(row =>
                    row[0] !== null && row[0] !== undefined && row[0] !== '' ? String(row[0]) : null
                );
                matrix = matrix.slice(1); // Remove header row
                matrix = matrix.map(row => row.slice(1)); // Remove ID column
                showStatus('Headers detected and removed. Processing data...', 'success');
            } else {
                currentHeaders = null;
                currentRowLabels = null;
            }
            
            // Build valid-row matrix only: all cells present, full width, numeric in [0, 1]
            const expectedCols = currentHeaders && Array.isArray(currentHeaders) && currentHeaders.length > 0
                ? currentHeaders.length
                : Math.max(...matrix.map(row => row.length));
            const validMatrix = [];
            const validIndices = [];
            const invalidIndices = [];
            // Per-row diagnostics for the invalid-rows panel.
            // excelRow = original 1-indexed Excel row (header row counted when present).
            const invalidInfo = [];
            // Feature header labels for reporting missing-column names. When
            // headers were present we skip the ID column (slice(1) was already
            // applied upstream), so currentHeaders[j] already maps to data col j.
            const featureHeaderNames = currentHeaders && Array.isArray(currentHeaders)
                ? currentHeaders.slice()
                : null;
            for (let i = 0; i < matrix.length; i++) {
                const row = matrix[i];
                // excelRow accounts for the header row (if detected) being row 1
                // and the ID column still being present in the original file —
                // so the number matches what the user sees in Excel's row gutter.
                const excelRow = hasHeaders ? i + 2 : i + 1;
                const rowId = currentRowLabels && currentRowLabels[i] != null
                    ? currentRowLabels[i]
                    : null;

                // Row is invalid if width is not exactly expected (missing trailing/extra cells)
                if (row.length !== expectedCols) {
                    invalidIndices.push(i);
                    invalidInfo.push({
                        excelRow,
                        id: rowId,
                        reason: 'wrong column count',
                        detail: `got ${row.length} cells, expected ${expectedCols}`,
                    });
                    continue;
                }

                const parsed = new Array(expectedCols);
                let rowValid = true;
                const blankCols = [];
                // IMPORTANT: iterate by index so sparse Excel holes are treated as missing
                for (let j = 0; j < expectedCols; j++) {
                    const raw = row[j];
                    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
                        rowValid = false;
                        blankCols.push(j);
                        // Keep scanning so we can report EVERY blank column, not
                        // just the first — useful when diagnosing a trailing
                        // empty column that's dragging many rows invalid.
                        continue;
                    }
                    const num = Number(typeof raw === 'string' ? raw.trim() : raw);
                    if (!Number.isFinite(num) || num < 0 || num > 1) {
                        showStatus('All non-empty rows must contain numeric values between 0 and 1.', 'error');
                        return;
                    }
                    parsed[j] = num;
                }

                if (!rowValid) {
                    invalidIndices.push(i);
                    // Describe the blank columns by header name when available,
                    // otherwise by 1-indexed position within the feature block.
                    const describedCols = blankCols.map((j) => {
                        const name = featureHeaderNames && featureHeaderNames[j];
                        return name ? `"${name}"` : `col ${j + 1}`;
                    });
                    const preview = describedCols.slice(0, 5).join(', ');
                    const suffix = describedCols.length > 5
                        ? ` (+${describedCols.length - 5} more)`
                        : '';
                    invalidInfo.push({
                        excelRow,
                        id: rowId,
                        reason: 'blank cell(s)',
                        detail: `${describedCols.length} blank: ${preview}${suffix}`,
                    });
                    continue;
                }

                validMatrix.push(parsed);
                validIndices.push(i);
            }

            if (validMatrix.length === 0) {
                showStatus('No valid rows found. Rows must have all cells present and values in [0, 1].', 'error');
                return;
            }

            // If no headers were provided, generate generic feature names
            if (!currentHeaders && validMatrix[0]) {
                currentHeaders = Array.from({ length: validMatrix[0].length }, (_, i) => `Feature ${i + 1}`);
            }

            currentOriginalRowCount = matrix.length;
            currentValidRowIndices = validIndices;
            if (currentRowLabels && Array.isArray(currentRowLabels)) {
                currentAllRowLabels = currentRowLabels.slice();
                currentRowLabels = validIndices.map(i => currentAllRowLabels[i]);
            } else {
                currentAllRowLabels = null;
                currentRowLabels = null;
            }

            currentData = validMatrix;
            document.getElementById('clusterBtn').disabled = false;
            showStatus(
                `File loaded: ${validMatrix.length} valid rows, ${invalidIndices.length} invalid rows (kept as NA in outputs). Matrix size: ${validMatrix.length} x ${validMatrix[0].length}`,
                'success'
            );
            renderInvalidRowsPanel(invalidInfo);
            if (invalidInfo.length > 0) {
                // Also log a clean table to the browser console so users can
                // copy or sort the full list without scrolling the UI panel.
                try { console.table(invalidInfo); } catch (_) { console.log(invalidInfo); }
            }
            
        } catch (error) {
            showStatus('Error reading file: ' + error.message, 'error');
        }
    };
    
    reader.readAsArrayBuffer(file);
}

async function runClustering() {
    if (!currentData) {
        showStatus('Please upload a file first', 'error');
        return;
    }

    const k = parseInt(document.getElementById('kInput').value || '1', 10);
    
    if (currentData.length < k + 1) {
        showStatus(`K value (${k}) is too large for matrix with ${currentData.length} rows`, 'error');
        return;
    }

    showStatus('Running clustering...', 'loading');
    document.getElementById('clusterBtn').disabled = true;

    try {
        const response = await axios.post(`${API_BASE}/api/cluster`, {
            matrix: currentData,
            k: k
        });

        const result = response.data;
        lastClusterResult = result;

        // Enable export buttons and show "Add cluster to your sheet" section
        const exportExcelBtn = document.getElementById('exportExcelBtn');
        const exportImageBtn = document.getElementById('exportImageBtn');
        if (exportExcelBtn) exportExcelBtn.disabled = false;
        if (exportImageBtn) exportImageBtn.disabled = false;
        const sheetSection = document.getElementById('sheetSection');
        if (sheetSection) sheetSection.classList.add('visible');

        visualizeGraph(result);
        
        // Update modularity score
        document.getElementById('modularityScore').textContent = 
            `Modularity: ${result.modularity.toFixed(4)} (${result.num_clusters} clusters)`;
        
        showStatus(`Clustering completed! Found ${result.num_clusters} clusters`, 'success');
        
    } catch (error) {
        console.error('Clustering error:', error);
        showStatus('Error during clustering: ' + (error.response?.data?.error || error.message), 'error');
    } finally {
        document.getElementById('clusterBtn').disabled = false;
    }
}

function visualizeGraph(data) {
    // Warm derived caches once so legend/charts/analysis reuse them.
    ensureClusterDerivatives(data);

    // Clear existing elements
    cy.elements().remove();

    // Prepare nodes with cluster colors; label = real ID when available
    const nodes = data.nodes.map(node => ({
        data: {
            id: node.id,
            cluster: node.cluster,
            label: getDisplayId(node.id)
        },
            style: {
                'background-color': clusterColors[node.cluster % clusterColors.length]
            }
    }));

    // Prepare edges
    const edges = data.edges.map(edge => ({
        data: {
            id: `${edge.source}-${edge.target}`,
            source: edge.source,
            target: edge.target,
            weight: edge.weight
        }
    }));

    // Add elements to cytoscape
    cy.add(nodes);
    cy.add(edges);

    cy.layout({ ...COSE_LAYOUT_OPTS }).run();

    // Update edge visibility
    updateEdgeVisibility();

    // Ensure the graph is nicely centered and fitted
    fitGraphToView();

    // Apply current label visibility preference after elements are added
    updateLabelVisibility();

    // Render legend (clusters and member counts)
    renderLegend(data);
    renderClusterPerClusterFeatureCharts(data);
}

function destroyClusterComparisonChart() {
    if (clusterComparisonChartInstance) {
        try {
            clusterComparisonChartInstance.destroy();
        } catch (e) { /* ignore */ }
        clusterComparisonChartInstance = null;
    }
    const grid = document.getElementById('clusterChartsGrid');
    if (grid) grid.innerHTML = '';
    const oeWrap = document.getElementById('clusterOETableWrap');
    const oeTable = document.getElementById('clusterOETable');
    if (oeTable) oeTable.innerHTML = '';
    if (oeWrap) oeWrap.style.display = 'none';
    const sumWrap = document.getElementById('clusterOESummaryWrap');
    const sumTable = document.getElementById('clusterOESummaryTable');
    if (sumTable) sumTable.innerHTML = '';
    if (sumWrap) sumWrap.style.display = 'none';
    setFeatureCompositionExportUi(false);
}

function setFeatureCompositionExportUi(visible) {
    const row = document.getElementById('clusterFeatureCompositionExportRow');
    const b1 = document.getElementById('exportFeatureCompositionPngBtn');
    const b2 = document.getElementById('exportFeatureCompositionPng2xBtn');
    if (row) row.style.display = visible ? 'flex' : 'none';
    if (b1) {
        b1.disabled = !visible;
    }
    if (b2) {
        b2.disabled = !visible;
    }
}

/**
 * Download the feature composition line chart as PNG. scale=2 upscales bitmap for sharper exports.
 */
function exportFeatureCompositionImage(scale) {
    const s = scale > 1 ? scale : 1;
    if (!clusterComparisonChartInstance) {
        showStatus('Run clustering first to generate the composition chart.', 'error');
        return;
    }
    try {
        const chart = clusterComparisonChartInstance;
        const canvas = chart.canvas;
        const dataUrl = typeof chart.toBase64Image === 'function'
            ? chart.toBase64Image('image/png', 1)
            : canvas.toDataURL('image/png');
        let outUrl = dataUrl;
        let filename = s > 1 ? 'feature_composition_2x.png' : 'feature_composition.png';
        if (s > 1) {
            const w = canvas.width;
            const h = canvas.height;
            const tmp = document.createElement('canvas');
            tmp.width = Math.round(w * s);
            tmp.height = Math.round(h * s);
            const ctx = tmp.getContext('2d');
            if (!ctx) {
                showStatus('Could not create export canvas.', 'error');
                return;
            }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
            outUrl = tmp.toDataURL('image/png');
        }
        const link = document.createElement('a');
        link.download = filename;
        link.href = outUrl;
        link.click();
        showStatus('Feature composition image exported.', 'success');
    } catch (err) {
        showStatus('Export failed: ' + (err.message || String(err)), 'error');
    }
}

/**
 * Format a value that is conceptually a "count" but may actually be a
 * fractional sum of continuous values. Integers (within a tiny epsilon)
 * render as plain integers; fractional values render with up to 2 decimals
 * and no trailing zeros. Used for display in the O/E table, legend pills,
 * and node panel.
 */
function formatCountish(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
    return n.toFixed(2).replace(/\.?0+$/, '');
}

/**
 * Global mean per feature across the full uploaded matrix.
 *
 * Returns, for each feature j, the mean of its values across all rows. For
 * purely binary 0/1 data this equals P(feature == 1) exactly — matching the
 * previous behavior — but it also handles continuous [0, 1] features (e.g. a
 * proportion-valued column like "nmpi") correctly rather than silently
 * counting only cells that happen to equal 1.
 */
function computeGlobalFeatureProportions(nFeatures) {
    const nRows = currentData.length;
    const globalSums = new Array(nFeatures).fill(0);
    for (let i = 0; i < nRows; i++) {
        const row = currentData[i];
        if (!row) continue;
        for (let j = 0; j < nFeatures; j++) {
            const v = Number(row[j]);
            if (Number.isFinite(v)) globalSums[j] += v;
        }
    }
    return globalSums.map((s) => (nRows > 0 ? s / nRows : 0));
}

/** Representative feature filter: count in cluster must be >= max(5, ceil(5% of cluster size)). */
function oeRepresentativeCountThreshold(clusterSize) {
    return Math.max(5, Math.ceil(clusterSize * 0.05));
}

function getTopOEEntriesForCluster(clusterId, nFeatures, data, featureLabels, clusterCounts, globalProp, topK) {
    const memberCount = getMemberCount(data, clusterId);
    const thresholdCount = oeRepresentativeCountThreshold(memberCount);
    const raw = clusterCounts.get(clusterId);
    const counts = raw
        ? raw.slice(0, nFeatures)
        : new Array(nFeatures).fill(0);
    while (counts.length < nFeatures) counts.push(0);

    const scored = [];
    for (let j = 0; j < nFeatures; j++) {
        const expP = globalProp[j] != null ? globalProp[j] : 0;
        if (expP <= 0) continue;
        const count = counts[j];
        if (count < thresholdCount) continue;
        const obsP = memberCount > 0 ? count / memberCount : 0;
        scored.push({
            rankKey: j,
            feature: featureLabels[j],
            count,
            observed: obsP,
            expected: expP,
            oe: obsP / expP
        });
    }
    scored.sort((a, b) => b.oe - a.oe || b.count - a.count || a.rankKey - b.rankKey);
    return {
        memberCount,
        thresholdCount,
        top: scored.slice(0, topK)
    };
}

/** Fill compact summary table: cluster + top 3 features with O/E values. */
function renderClusterOESummaryTable(data, clusterIds, nFeatures, featureLabels, clusterCounts, globalProp) {
    const wrap = document.getElementById('clusterOESummaryWrap');
    const table = document.getElementById('clusterOESummaryTable');
    if (!wrap || !table) return;
    table.innerHTML = '';

    const thead = document.createElement('thead');
    const trh = document.createElement('tr');
    ['Cluster', 'Top 1', 'Top 2', 'Top 3'].forEach((h) => {
        const th = document.createElement('th');
        th.textContent = h;
        trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    clusterIds.forEach((clusterId) => {
        const { top } = getTopOEEntriesForCluster(
            clusterId,
            nFeatures,
            data,
            featureLabels,
            clusterCounts,
            globalProp,
            3
        );

        const tr = document.createElement('tr');
        const tdC = document.createElement('td');
        tdC.textContent = String(clusterId);
        tdC.classList.add('col-cluster');
        tdC.style.backgroundColor = clusterColors[clusterId % clusterColors.length];
        tdC.style.color = '#fff';
        tr.appendChild(tdC);

        for (let i = 0; i < 3; i++) {
            const td = document.createElement('td');
            const entry = top[i];
            td.textContent = entry ? `${entry.feature} (${entry.oe.toFixed(3)})` : '—';
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    });

    table.appendChild(tbody);
    wrap.style.display = 'block';
}

/** Fill O/E analysis table: only top 3 features per cluster. */
function renderClusterFeatureOETable(data, clusterIds, nFeatures, featureLabels, clusterCounts, globalProp) {
    const wrap = document.getElementById('clusterOETableWrap');
    const table = document.getElementById('clusterOETable');
    if (!wrap || !table) return;
    table.innerHTML = '';

    const thead = document.createElement('thead');
    const trh = document.createElement('tr');
    ['Cluster', 'Members', 'Min count (repr.)', 'Rank', 'Feature', 'Count', 'Observed %', 'Global %', 'O/E'].forEach((h) => {
        const th = document.createElement('th');
        th.textContent = h;
        trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    clusterIds.forEach((clusterId) => {
        const { memberCount, thresholdCount, top } = getTopOEEntriesForCluster(
            clusterId,
            nFeatures,
            data,
            featureLabels,
            clusterCounts,
            globalProp,
            3
        );
        if (top.length === 0) {
            const tr = document.createElement('tr');
            const tdC = document.createElement('td');
            tdC.textContent = String(clusterId);
            tdC.classList.add('col-cluster');
            tdC.style.backgroundColor = clusterColors[clusterId % clusterColors.length];
            tdC.style.color = '#fff';
            const tdM = document.createElement('td');
            tdM.textContent = String(memberCount);
            const tdThr = document.createElement('td');
            tdThr.textContent = String(thresholdCount);
            const tdMsg = document.createElement('td');
            tdMsg.colSpan = 6;
            tdMsg.textContent = 'No features meet the representative count threshold (count ≥ max(5, 5% of cluster size)).';
            tdMsg.style.color = '#666';
            tr.appendChild(tdC);
            tr.appendChild(tdM);
            tr.appendChild(tdThr);
            tr.appendChild(tdMsg);
            tbody.appendChild(tr);
            return;
        }
        top.forEach((entry, idx) => {
            const tr = document.createElement('tr');
            const oeRank = idx + 1;
            if (oeRank === 1) tr.classList.add('oe-top-rank-1');
            else if (oeRank === 2) tr.classList.add('oe-top-rank-2');
            else tr.classList.add('oe-top-rank-3');

            const tdC = document.createElement('td');
            tdC.textContent = String(clusterId);
            tdC.classList.add('col-cluster');
            tdC.style.backgroundColor = clusterColors[clusterId % clusterColors.length];
            tdC.style.color = '#fff';
            const tdM = document.createElement('td');
            tdM.textContent = String(memberCount);
            const tdThr = document.createElement('td');
            tdThr.textContent = String(thresholdCount);
            const tdR = document.createElement('td');
            tdR.textContent = '#' + oeRank;
            const tdF = document.createElement('td');
            tdF.textContent = entry.feature;
            const tdCnt = document.createElement('td');
            tdCnt.textContent = formatCountish(entry.count);
            const tdObs = document.createElement('td');
            tdObs.textContent = (entry.observed * 100).toFixed(2) + '%';
            const tdG = document.createElement('td');
            tdG.textContent = (entry.expected * 100).toFixed(2) + '%';
            const tdOE = document.createElement('td');
            tdOE.textContent = entry.oe.toFixed(3);
            if (entry.oe > 1.05) tdOE.style.fontWeight = '700';
            if (entry.oe < 0.95) tdOE.style.color = '#555';

            tr.appendChild(tdC);
            tr.appendChild(tdM);
            tr.appendChild(tdThr);
            tr.appendChild(tdR);
            tr.appendChild(tdF);
            tr.appendChild(tdCnt);
            tr.appendChild(tdObs);
            tr.appendChild(tdG);
            tr.appendChild(tdOE);
            tbody.appendChild(tr);
        });
    });
    table.appendChild(tbody);
    wrap.style.display = 'block';
}

/**
 * One line chart: x = features (columns), y = mean feature value per cluster × 100.
 * Equivalent to "% of cluster members with feature == 1" for binary 0/1 data,
 * and to "mean value × 100" for continuous [0, 1] data.
 * Each cluster is a line in that cluster's graph color.
 */
function renderClusterPerClusterFeatureCharts(data) {
    const panel = document.getElementById('clusterInsights');
    const grid = document.getElementById('clusterChartsGrid');
    if (!panel || !grid) return;

    destroyClusterComparisonChart();

    if (!data || !Array.isArray(data.nodes) || !currentData || !currentHeaders || typeof Chart === 'undefined') {
        panel.style.display = 'none';
        return;
    }

    ensureClusterDerivatives(data);
    const clusterCounts = data._clusterCounts;
    const clusterIds = Array.from(new Set(data.nodes.map(n => n.cluster))).sort((a, b) => a - b);
    if (clusterIds.length === 0) {
        panel.style.display = 'none';
        return;
    }

    const nFeatures = Math.min(
        currentHeaders.length,
        currentData[0] ? currentData[0].length : 0
    );
    if (nFeatures === 0) {
        panel.style.display = 'none';
        return;
    }

    const labels = currentHeaders.slice(0, nFeatures).map((h, i) =>
        String(h != null && h !== '' ? h : `Feature ${i + 1}`)
    );

    const globalProp = data._globalPropFor === nFeatures
        ? data._globalProp
        : computeGlobalFeatureProportions(nFeatures);

    /** @type {{ memberCount: number, counts: number[] }[]} */
    const metaByDatasetIndex = [];

    const datasets = clusterIds.map((clusterId) => {
        const memberCount = getMemberCount(data, clusterId);
        const raw = clusterCounts.get(clusterId);
        const counts = raw
            ? raw.slice(0, nFeatures)
            : new Array(nFeatures).fill(0);
        while (counts.length < nFeatures) counts.push(0);

        const dataPct = counts.map((c) =>
            memberCount > 0 ? (c / memberCount) * 100 : 0
        );

        metaByDatasetIndex.push({ memberCount, counts });

        const color = clusterColors[clusterId % clusterColors.length];
        const densePoints = nFeatures > 50;

        return {
            label: `Cluster ${clusterId} (n=${memberCount})`,
            data: dataPct,
            borderColor: color,
            backgroundColor: color,
            fill: false,
            tension: 0.15,
            pointRadius: densePoints ? 0 : 3,
            pointHoverRadius: 5,
            borderWidth: 2,
            spanGaps: false
        };
    });

    const wrap = document.createElement('div');
    wrap.className = 'cluster-line-chart-wrap';
    const canvas = document.createElement('canvas');
    canvas.id = 'clusterFeaturesLineChart';
    canvas.setAttribute('aria-label', 'Feature prevalence by cluster');
    wrap.appendChild(canvas);
    grid.appendChild(wrap);

    clusterComparisonChartInstance = new Chart(canvas, {
        type: 'line',
        data: {
            labels,
            datasets
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: {
                mode: 'index',
                intersect: false
            },
            plugins: {
                legend: {
                    display: true,
                    position: 'top'
                },
                title: {
                    display: true,
                    // Mean × 100 is equivalent to "% of members with feature == 1"
                    // for binary data and to "mean value × 100" for continuous
                    // [0, 1] data — so the same chart works for both.
                    text: 'Mean feature value per cluster (× 100)',
                    font: { size: 14 }
                },
                tooltip: {
                    callbacks: {
                        label: function (ctx) {
                            const meta = metaByDatasetIndex[ctx.datasetIndex];
                            if (!meta) return ` ${ctx.dataset.label}: ${ctx.parsed.y.toFixed(1)}%`;
                            const j = ctx.dataIndex;
                            const cnt = meta.counts[j] != null ? meta.counts[j] : 0;
                            const pct = ctx.parsed.y;
                            const expP = globalProp[j] != null ? globalProp[j] : 0;
                            const obsP = meta.memberCount > 0 ? cnt / meta.memberCount : 0;
                            const oe = expP > 0 ? obsP / expP : null;
                            const oeStr = oe == null ? 'O/E: N/A' : `O/E: ${oe.toFixed(3)}`;
                            const gStr = `global: ${(expP * 100).toFixed(1)}%`;
                            // cnt is a sum of feature values — may be fractional for continuous features.
                            return ` ${ctx.dataset.label}: ${pct.toFixed(1)}% (sum ${formatCountish(cnt)}/${meta.memberCount}) · ${gStr} · ${oeStr}`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    title: { display: true, text: 'Feature (column)' },
                    ticks: {
                        maxRotation: 65,
                        minRotation: 45,
                        autoSkip: true,
                        maxTicksLimit: 48
                    }
                },
                y: {
                    beginAtZero: true,
                    max: 100,
                    title: { display: true, text: 'Cluster mean × 100 (% for binary data)' },
                    ticks: {
                        callback: function (v) {
                            return v + '%';
                        }
                    }
                }
            }
        }
    });

    requestAnimationFrame(() => {
        try {
            if (clusterComparisonChartInstance) clusterComparisonChartInstance.resize();
        } catch (e) { /* ignore */ }
    });

    renderClusterOESummaryTable(data, clusterIds, nFeatures, labels, clusterCounts, globalProp);
    renderClusterFeatureOETable(data, clusterIds, nFeatures, labels, clusterCounts, globalProp);

    panel.style.display = 'block';
    setFeatureCompositionExportUi(true);
}

function toggleEdgesVisibility() {
    edgesVisible = !edgesVisible;
    const btn = document.getElementById('toggleEdges');
    btn.textContent = edgesVisible ? 'Hide Edges' : 'Show Edges';
    btn.classList.toggle('active', edgesVisible);
    updateEdgeVisibility();
}

function toggleLabelsVisibility() {
    labelsVisible = !labelsVisible;
    const btn = document.getElementById('toggleLabels');
    btn.textContent = labelsVisible ? 'Hide Labels' : 'Show Labels';
    btn.classList.toggle('active', labelsVisible);

    updateLabelVisibility();
}

function updateEdgeVisibility() {
    cy.edges().style('display', edgesVisible ? 'element' : 'none');
}

function updateLabelVisibility() {
    if (!cy) return;
    // Update via stylesheet for performance instead of per-node iteration
    cy.style()
      .selector('node')
      .style('label', labelsVisible ? 'data(label)' : '')
      .update();
}

// Get the display ID for a node (real ID from data when available, else index)
function getDisplayId(nodeId) {
    const idx = typeof nodeId === 'number' ? nodeId : parseInt(nodeId, 10);
    if (currentRowLabels && Array.isArray(currentRowLabels) && !Number.isNaN(idx) && currentRowLabels[idx] != null) {
        return String(currentRowLabels[idx]);
    }
    return String(nodeId);
}

// Per-cluster property (column) sums for legend/export.
//
// Despite the historical name "counts", each entry is the SUM of feature
// values across the cluster's members. For purely binary 0/1 data this is
// identical to the count of members with feature == 1 (old behavior), but it
// also correctly accumulates continuous [0, 1] feature values. Downstream we
// divide by cluster size to get the mean per member (equivalent to the old
// "proportion of members with feature == 1" when the data is binary).
function getClusterPropertyCounts(data) {
    if (!data || !Array.isArray(data.nodes) || !currentData || !currentHeaders) return new Map();
    const clusterCounts = new Map();
    data.nodes.forEach(n => {
        const c = n.cluster;
        const idx = typeof n.id === 'number' ? n.id : parseInt(n.id, 10);
        if (Number.isNaN(idx) || !currentData[idx]) return;
        if (!clusterCounts.has(c)) clusterCounts.set(c, new Array(currentHeaders.length).fill(0));
        const row = currentData[idx];
        const counts = clusterCounts.get(c);
        for (let j = 0; j < row.length && j < counts.length; j++) {
            const v = Number(row[j]);
            if (Number.isFinite(v)) counts[j] += v;
        }
    });
    return clusterCounts;
}

// Top property names for a cluster: exact column headers, sorted by representativeness (count / cluster size) descending.
function getTopPropertyHeadersForCluster(clusterCounts, clusterId, clusterSize, maxN) {
    if (!currentHeaders || !clusterCounts.has(clusterId) || clusterSize <= 0) return [];
    const counts = clusterCounts.get(clusterId);
    const ranked = counts
        .map((c, i) => ({ name: currentHeaders[i], count: c, proportion: c / clusterSize }))
        .filter(r => r.count > 0)
        .sort((a, b) => b.proportion - a.proportion || b.count - a.count);
    return ranked.slice(0, maxN).map(r => r.name);
}

function renderLegend(data) {
    const legend = document.getElementById('legend');
    const list = document.getElementById('legendList');
    const summary = document.getElementById('legendSummary');
    if (!legend || !list) return;
    if (!data || !Array.isArray(data.nodes)) {
        legend.style.display = 'none';
        list.innerHTML = '';
        if (summary) { summary.style.display = 'none'; summary.textContent = ''; }
        return;
    }

    ensureClusterDerivatives(data);
    const clusterCounts = data._clusterCounts;
    const entries = Array.from(new Set(data.nodes.map(n => n.cluster))).sort((a, b) => a - b);
    const total = data.nodes.length;
    if (summary) {
        summary.innerHTML = `Clusters: ${entries.length} • Nodes: ${total}`;
        summary.style.display = 'block';
    }

    const maxPropsToShow = 15;
    const items = entries.map((clusterId) => {
        const color = clusterColors[clusterId % clusterColors.length];
        const count = getMemberCount(data, clusterId);
        const headerNames = getTopPropertyHeadersForCluster(clusterCounts, clusterId, count, maxPropsToShow);
        const propsHtml = headerNames.length > 0
            ? headerNames.map(name => `<span class="cluster-prop-pill">${name}</span>`).join('')
            : '<span class="cluster-prop-pill">—</span>';
        return `
            <div class="legend-item">
                <span class="legend-swatch" style="background: ${color}"></span>
                <div>
                    <div class="cluster-line">
                        <span class="cluster-badge" style="background: ${color}">Cluster ${clusterId}</span>
                        <span class="cluster-members">${count} ${count === 1 ? 'member' : 'members'}</span>
                    </div>
                    <div class="cluster-props-label">Columns:</div>
                    <div class="cluster-props-list">
                        ${propsHtml}
                    </div>
                </div>
            </div>
        `;
    }).join('');

    list.innerHTML = items;
    legend.style.display = items ? 'block' : 'none';
}

function showNodePanel(node) {
    const panel = document.getElementById('nodeDetails');
    const nodeEl = document.getElementById('nodeDetailsContent');
    const clusterEl = document.getElementById('clusterDetailsContent');
    if (!panel || !nodeEl || !clusterEl) return;

    // Node info
    let nodeFeaturesHtml = '';
    if (currentHeaders && Array.isArray(currentData)) {
        const index = node.data('id');
        const rowIndex = typeof index === 'number' ? index : parseInt(index, 10);
        if (!Number.isNaN(rowIndex) && currentData[rowIndex]) {
            const row = currentData[rowIndex];
            // Any non-zero value counts as "active" so continuous [0, 1]
            // features aren't silently hidden. Binary 1s render as just the
            // feature name; fractional values append the numeric value.
            const active = [];
            for (let i = 0; i < row.length && i < currentHeaders.length; i++) {
                const v = Number(row[i]);
                if (!Number.isFinite(v) || v === 0) continue;
                active.push(v === 1 ? currentHeaders[i] : `${currentHeaders[i]} (${formatCountish(v)})`);
            }
            nodeFeaturesHtml = active.length > 0
                ? `<div><strong>Features (${active.length}):</strong> ${active.slice(0, 30).join(', ')}${active.length > 30 ? '…' : ''}</div>`
                : `<div><strong>Features:</strong> None</div>`;
        }
    }

    const nodeId = node.data('id');
    const displayId = getDisplayId(nodeId);
    const cluster = node.data('cluster');
    const degree = node.degree();
    nodeEl.innerHTML = `
        <div><strong>ID:</strong> ${displayId}</div>
        <div><strong>Cluster:</strong> ${cluster}</div>
        <div><strong>Degree:</strong> ${degree}</div>
        ${nodeFeaturesHtml}
    `;

    // Cluster info: properties (exact column headers from file) and member count — no ID list
    const clusterNodes = cy.nodes().filter(n => n.data('cluster') === cluster);
    const clusterSize = clusterNodes.length;
    let clusterPropsHtml = '';
    if (currentHeaders && Array.isArray(currentData)) {
        // Accumulate SUMS of feature values (identical to count-of-1s for
        // binary data, but also handles continuous [0, 1] features correctly).
        const counts = new Array(currentHeaders.length).fill(0);
        clusterNodes.forEach(n => {
            const idx = typeof n.data('id') === 'number' ? n.data('id') : parseInt(n.data('id'), 10);
            if (!Number.isNaN(idx) && currentData[idx]) {
                const row = currentData[idx];
                for (let i = 0; i < row.length && i < counts.length; i++) {
                    const v = Number(row[i]);
                    if (Number.isFinite(v)) counts[i] += v;
                }
            }
        });
        const clusterSize = clusterNodes.length;
        const ranked = counts
            .map((c, i) => ({ name: currentHeaders[i], c, proportion: clusterSize > 0 ? c / clusterSize : 0 }))
            .filter(r => r.c > 0)
            .sort((a, b) => b.proportion - a.proportion || b.c - a.c)
            .slice(0, 25);
        const pills = ranked.map(r => `<span class="cluster-prop-pill">${r.name} (${formatCountish(r.c)})</span>`);
        clusterPropsHtml = pills.length > 0
            ? `<div class="cluster-props-label">Columns in this cluster:</div><div class="cluster-props-list">${pills.join('')}</div>`
            : `<div class="cluster-props-label">Columns in this cluster:</div><div class="cluster-props-list"><span class="cluster-prop-pill">None</span></div>`;
    }
    clusterEl.innerHTML = `
        <div><strong>Members:</strong> ${clusterSize}</div>
        ${clusterPropsHtml}
    `;

    panel.style.display = 'block';
}

function hideNodePanel() {
    const panel = document.getElementById('nodeDetails');
    if (panel) panel.style.display = 'none';
}

function showStatus(message, type) {
    const status = document.getElementById('status');
    status.textContent = message;
    status.className = `status ${type}`;
    status.style.display = 'block';
    
    // Auto-hide success messages after 3 seconds
    if (type === 'success') {
        setTimeout(() => {
            status.style.display = 'none';
        }, 3000);
    }
}

/**
 * Render a collapsible panel listing every invalid row with its Excel row
 * number, ID (if available), reason, and specific columns at fault. Created
 * dynamically so no HTML changes are required.
 */
function renderInvalidRowsPanel(invalidInfo) {
    const existing = document.getElementById('invalidRowsPanel');
    if (!Array.isArray(invalidInfo) || invalidInfo.length === 0) {
        if (existing) existing.remove();
        return;
    }
    const status = document.getElementById('status');
    const parent = status && status.parentNode ? status.parentNode : document.body;

    let panel = existing;
    if (!panel) {
        panel = document.createElement('details');
        panel.id = 'invalidRowsPanel';
        panel.style.margin = '8px 0';
        panel.style.padding = '8px 12px';
        panel.style.border = '1px solid #f0c674';
        panel.style.borderRadius = '6px';
        panel.style.background = '#fff8e1';
        panel.style.fontSize = '13px';
        if (status && status.nextSibling) {
            parent.insertBefore(panel, status.nextSibling);
        } else {
            parent.appendChild(panel);
        }
    }
    panel.innerHTML = '';

    const summary = document.createElement('summary');
    summary.style.cursor = 'pointer';
    summary.style.fontWeight = '600';
    summary.textContent = `${invalidInfo.length} invalid row${invalidInfo.length === 1 ? '' : 's'} excluded from clustering (click to expand)`;
    panel.appendChild(summary);

    const wrap = document.createElement('div');
    wrap.style.maxHeight = '260px';
    wrap.style.overflow = 'auto';
    wrap.style.marginTop = '8px';

    const table = document.createElement('table');
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    table.style.fontSize = '12px';

    const thead = document.createElement('thead');
    const trh = document.createElement('tr');
    ['Excel row', 'ID', 'Reason', 'Detail'].forEach((h) => {
        const th = document.createElement('th');
        th.textContent = h;
        th.style.textAlign = 'left';
        th.style.borderBottom = '1px solid #e0c080';
        th.style.padding = '4px 6px';
        th.style.position = 'sticky';
        th.style.top = '0';
        th.style.background = '#fff8e1';
        trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    invalidInfo.forEach((info) => {
        const tr = document.createElement('tr');
        [
            String(info.excelRow),
            info.id != null ? String(info.id) : '—',
            info.reason,
            info.detail,
        ].forEach((val) => {
            const td = document.createElement('td');
            td.textContent = val;
            td.style.padding = '3px 6px';
            td.style.borderBottom = '1px solid #f0e0b0';
            td.style.verticalAlign = 'top';
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    panel.appendChild(wrap);
}

function fitGraphToView() {
    if (!cy) return;
    const elements = cy.elements();
    if (!elements || elements.length === 0) return;
    cy.animate({
        fit: {
            eles: elements,
            padding: 40
        }
    }, { duration: 250, easing: 'ease-out' });
}

// Build map: ID (from original data) -> cluster number. Used to match uploaded sheet rows.
// Result is memoized per lastClusterResult because it's O(n) and rebuilt on every sheet upload.
function buildIdToCluster() {
    if (!lastClusterResult || !Array.isArray(lastClusterResult.nodes)) return {};
    if (lastClusterResult._idToCluster) return lastClusterResult._idToCluster;
    const map = {};
    const allClusters = buildAllRowClusterAssignments();
    allClusters.forEach((cluster, originalIdx) => {
        const rowId = getDisplayIdFromOriginalIndex(originalIdx);
        map[String(rowId)] = cluster;
    });
    lastClusterResult._idToCluster = map;
    return map;
}

function getDisplayIdFromOriginalIndex(originalIdx) {
    if (currentAllRowLabels && Array.isArray(currentAllRowLabels) && currentAllRowLabels[originalIdx] != null) {
        return String(currentAllRowLabels[originalIdx]);
    }
    return String(originalIdx);
}

// Build full-length cluster assignments preserving original row order; invalid/unclustered rows => 'NA'
function buildAllRowClusterAssignments() {
    const totalRows = currentOriginalRowCount > 0
        ? currentOriginalRowCount
        : (currentAllRowLabels ? currentAllRowLabels.length : currentData.length);
    const out = new Array(totalRows).fill('NA');
    if (!lastClusterResult || !Array.isArray(lastClusterResult.nodes) || !Array.isArray(currentValidRowIndices)) {
        return out;
    }
    lastClusterResult.nodes.forEach(n => {
        const validIdx = typeof n.id === 'number' ? n.id : parseInt(n.id, 10);
        if (Number.isNaN(validIdx)) return;
        const originalIdx = currentValidRowIndices[validIdx];
        if (originalIdx == null) return;
        out[originalIdx] = n.cluster;
    });
    return out;
}

function handleSheetUpload(file) {
    if (!file || !file.name.endsWith('.xlsx')) {
        showStatus('Please select an Excel file (.xlsx)', 'error');
        return;
    }
    if (!lastClusterResult) {
        showStatus('Run clustering first, then upload your sheet.', 'error');
        return;
    }
    const idToCluster = buildIdToCluster();
    const reader = new FileReader();
    reader.onload = function (e) {
        try {
            const data = new Uint8Array(e.target.result);
            const workbook = XLSX.read(data, { type: 'array' });
            const sheet = workbook.Sheets[workbook.SheetNames[0]];

            // Authoritative column count: use the sheet's own range (!ref).
            // sheet_to_json's row lengths cannot be trusted — rows are often
            // truncated at the last non-empty cell, and even defval does not
            // always pad up to the full width. Decoding !ref gives us the real
            // column span of the sheet.
            let sheetNCols = 0;
            if (sheet['!ref']) {
                const range = XLSX.utils.decode_range(sheet['!ref']);
                sheetNCols = range.e.c - range.s.c + 1;
            }

            // Pass an explicit range to force a rectangular aoa.
            const rows = XLSX.utils.sheet_to_json(sheet, {
                header: 1,
                defval: '',
                blankrows: false,
                range: sheet['!ref'] || undefined,
            });
            if (!rows || rows.length === 0) {
                showStatus('The Excel file appears to be empty', 'error');
                return;
            }
            const firstRow = rows[0] || [];
            // Final nCols = max of the sheet range and any row that still came
            // back wider than that (shouldn't happen, but defensive).
            const nCols = Math.max(
                sheetNCols,
                rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
            );
            const headers = Array.from({ length: nCols }, (_, i) => (firstRow[i] != null ? String(firstRow[i]) : ''));
            const dataRows = rows.slice(1);
            const newHeaders = [...headers, 'Cluster'];
            const newRows = dataRows.map(row => {
                const idVal = row ? row[0] : undefined;
                const idStr = idVal != null ? String(idVal).trim() : '';
                const cluster = idStr in idToCluster ? idToCluster[idStr] : '';
                // Pad short rows to nCols (do not truncate) so Cluster always
                // lands in the column right after the last original column.
                const arr = Array.from({ length: nCols }, (_, i) => (row && row[i] !== undefined ? row[i] : ''));
                arr.push(cluster);
                return arr;
            });
            sheetResultData = [newHeaders, ...newRows];
            renderSheetTable(newHeaders, newRows);
            document.getElementById('sheetTableWrap').style.display = 'block';
            document.getElementById('sheetDownloadWrap').style.display = 'block';
            document.getElementById('sheetUploadLabel').textContent = `Loaded: ${file.name} (${newRows.length} rows)`;
            showStatus(`Sheet loaded. Matched ${newRows.filter(r => r[r.length - 1] !== '').length} rows to clusters.`, 'success');
        } catch (err) {
            showStatus('Error reading sheet: ' + err.message, 'error');
        }
    };
    reader.readAsArrayBuffer(file);
}

function renderSheetTable(headers, rows) {
    const wrap = document.getElementById('sheetTableWrap');
    const table = document.getElementById('sheetTable');
    if (!table) return;
    table.innerHTML = '';
    const thead = document.createElement('thead');
    const trHead = document.createElement('tr');
    headers.forEach((h, i) => {
        const th = document.createElement('th');
        th.textContent = h;
        if (h === 'Cluster') th.classList.add('col-cluster');
        trHead.appendChild(th);
    });
    thead.appendChild(trHead);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    const maxRows = 500;
    rows.slice(0, maxRows).forEach(row => {
        const tr = document.createElement('tr');
        row.forEach((cell, j) => {
            const td = document.createElement('td');
            const value = cell === undefined || cell === null ? '' : String(cell);
            td.textContent = value;
            if (headers[j] === 'Cluster') {
                td.classList.add('col-cluster');
                const num = Number(value);
                if (!Number.isNaN(num)) {
                    const color = clusterColors[num % clusterColors.length];
                    td.style.backgroundColor = color;
                    td.style.color = '#fff';
                }
            }
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });
    if (rows.length > maxRows) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = headers.length;
        td.textContent = `… and ${rows.length - maxRows} more rows (download Excel for full data)`;
        td.style.color = '#666';
        tr.appendChild(td);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
}

/**
 * Build an aoa mapping each cluster id to its top-3 features by O/E ratio.
 * Uses the same scoring + representative-count filter as the on-screen
 * "Cluster O/E Summary" table so the Excel mapping matches what the user sees.
 * Returns null if clustering state or feature data is unavailable.
 */
function buildClusterTopOEMappingAoa() {
    if (!lastClusterResult || !Array.isArray(lastClusterResult.nodes)) return null;
    if (!currentHeaders || !currentData || !currentData[0]) return null;

    ensureClusterDerivatives(lastClusterResult);
    const clusterCounts = lastClusterResult._clusterCounts;
    const globalProp = lastClusterResult._globalProp;
    if (!clusterCounts || !globalProp) return null;

    const nFeatures = Math.min(currentHeaders.length, currentData[0].length);
    if (nFeatures === 0) return null;

    const labels = currentHeaders.slice(0, nFeatures).map((h, i) =>
        String(h != null && h !== '' ? h : `Feature ${i + 1}`)
    );

    const clusterIds = Array.from(new Set(lastClusterResult.nodes.map(n => n.cluster)))
        .sort((a, b) => a - b);

    const header = [
        'Cluster', 'Members',
        'Top 1 Feature', 'Top 1 O/E',
        'Top 2 Feature', 'Top 2 O/E',
        'Top 3 Feature', 'Top 3 O/E'
    ];
    const aoa = [header];
    clusterIds.forEach((clusterId) => {
        const { memberCount, top } = getTopOEEntriesForCluster(
            clusterId, nFeatures, lastClusterResult, labels, clusterCounts, globalProp, 3
        );
        const row = [clusterId, memberCount];
        for (let i = 0; i < 3; i++) {
            const entry = top[i];
            row.push(entry ? entry.feature : '');
            row.push(entry ? Number(entry.oe.toFixed(3)) : '');
        }
        aoa.push(row);
    });
    return aoa;
}

function downloadSheetWithCluster() {
    if (!sheetResultData || sheetResultData.length === 0) {
        showStatus('Upload and process a sheet first.', 'error');
        return;
    }
    try {
        const ws = XLSX.utils.aoa_to_sheet(sheetResultData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');

        // Second sheet: cluster → top-3 features by O/E
        const mappingAoa = buildClusterTopOEMappingAoa();
        if (mappingAoa && mappingAoa.length > 1) {
            const wsMap = XLSX.utils.aoa_to_sheet(mappingAoa);
            XLSX.utils.book_append_sheet(wb, wsMap, 'Cluster Top Features');
        }

        XLSX.writeFile(wb, 'sheet_with_cluster.xlsx');
        showStatus('Excel downloaded.', 'success');
    } catch (err) {
        showStatus('Download failed: ' + err.message, 'error');
    }
}

function runClusterAnalysis() {
    if (!sheetResultData || sheetResultData.length < 2) {
        showStatus('Upload a sheet and add clusters first.', 'error');
        return;
    }
    const colInput = document.getElementById('analysisColumnInput');
    const opSelect = document.getElementById('analysisOpSelect');
    if (!colInput || !opSelect) return;
    const colNameRaw = colInput.value || '';
    const colName = colNameRaw.trim().toLowerCase();
    if (!colName) {
        showStatus('Please type a column header.', 'error');
        return;
    }
    const op = opSelect.value === 'average' ? 'average' : 'count';

    const headers = sheetResultData[0].map(h => (h != null ? String(h) : ''));
    const targetIdx = headers.findIndex(h => h.trim().toLowerCase() === colName);
    if (targetIdx === -1) {
        showStatus(`Column header "${colNameRaw}" not found in uploaded sheet.`, 'error');
        return;
    }
    const clusterIdx = headers.findIndex(h => h === 'Cluster');
    if (clusterIdx === -1) {
        showStatus('No Cluster column found. Please upload a sheet after clustering.', 'error');
        return;
    }

    const rows = sheetResultData.slice(1);
    const stats = {}; // cluster -> { sum, countNumeric, members }
    rows.forEach(row => {
        const clusterVal = row[clusterIdx];
        if (clusterVal === '' || clusterVal === null || clusterVal === undefined) return;
        const cKey = String(clusterVal);
        if (!stats[cKey]) stats[cKey] = { sum: 0, countNumeric: 0, members: 0 };
        stats[cKey].members += 1;
        const cell = row[targetIdx];
        if (cell !== '' && cell !== null && cell !== undefined) {
            const num = Number(cell);
            if (!Number.isNaN(num)) {
                stats[cKey].sum += num;
                stats[cKey].countNumeric += 1;
            }
        }
    });

    const clusterKeys = Object.keys(stats).sort((a, b) => Number(a) - Number(b));
    if (clusterKeys.length === 0) {
        showStatus('No clusters with data found for this column.', 'error');
        return;
    }

    const tableWrap = document.getElementById('analysisResultWrap');
    const table = document.getElementById('analysisResultTable');
    if (!table) return;
    table.innerHTML = '';

    const thead = document.createElement('thead');
    const trHead = document.createElement('tr');
    ['Cluster', 'Members', op === 'count' ? 'Count' : 'Average'].forEach(h => {
        const th = document.createElement('th');
        th.textContent = h;
        trHead.appendChild(th);
    });
    thead.appendChild(trHead);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    clusterKeys.forEach(cKey => {
        const s = stats[cKey];
        const tr = document.createElement('tr');
        const tdCluster = document.createElement('td');
        tdCluster.textContent = cKey;
        tdCluster.classList.add('col-cluster');
        {
            const num = Number(cKey);
            if (!Number.isNaN(num)) {
                const color = clusterColors[num % clusterColors.length];
                tdCluster.style.backgroundColor = color;
                tdCluster.style.color = '#fff';
            }
        }
        const tdMembers = document.createElement('td');
        tdMembers.textContent = String(s.members);
        const tdMetric = document.createElement('td');
        let value;
        if (op === 'count') {
            value = s.sum;
        } else {
            value = s.countNumeric > 0 ? s.sum / s.countNumeric : 0;
        }
        tdMetric.textContent = op === 'average' ? value.toFixed(4) : String(value);
        tr.appendChild(tdCluster);
        tr.appendChild(tdMembers);
        tr.appendChild(tdMetric);
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    if (tableWrap) tableWrap.style.display = 'block';

    // Column chart: x = clusters, y = metric (e.g. "dead count")
    const chartWrap = document.getElementById('analysisChartWrap');
    if (!chartWrap) return;
    chartWrap.style.display = 'block';

    const values = clusterKeys.map(cKey => {
        const s = stats[cKey];
        return op === 'count' ? s.sum : (s.countNumeric > 0 ? s.sum / s.countNumeric : 0);
    });
    const barColors = clusterKeys.map(cKey => {
        const num = Number(cKey);
        return Number.isNaN(num) ? '#999' : clusterColors[num % clusterColors.length];
    });
    const yLabel = colNameRaw.trim() + ' ' + (op === 'count' ? 'count' : 'average');

    // Build cluster -> list of property names for tooltip (from clustering data)
    const clusterPropertiesMap = {};
    if (lastClusterResult && currentHeaders && currentData) {
        ensureClusterDerivatives(lastClusterResult);
        const clusterCounts = lastClusterResult._clusterCounts;
        clusterKeys.forEach(cKey => {
            const members = stats[cKey] ? stats[cKey].members : 0;
            clusterPropertiesMap[cKey] = getTopPropertyHeadersForCluster(clusterCounts, Number(cKey), members, 25);
        });
    }

    if (analysisChartInstance) {
        analysisChartInstance.destroy();
        analysisChartInstance = null;
    }
    // Remove any existing canvas so we get a fresh one with correct size
    const oldCanvas = document.getElementById('analysisChart');
    if (oldCanvas) oldCanvas.remove();

    const chartCanvas = document.createElement('canvas');
    chartCanvas.id = 'analysisChart';
    chartCanvas.setAttribute('aria-label', yLabel + ' by cluster');
    chartWrap.appendChild(chartCanvas);

    if (typeof Chart !== 'undefined') {
        analysisChartInstance = new Chart(chartCanvas, {
            type: 'bar',
            data: {
                labels: clusterKeys.map(k => 'Cluster ' + k),
                datasets: [{
                    label: yLabel,
                    data: values,
                    backgroundColor: barColors,
                    borderColor: barColors.map(c => c),
                    borderWidth: 1
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    title: {
                        display: true,
                        text: yLabel + ' by cluster'
                    },
                    tooltip: {
                        callbacks: {
                            afterBody: function (tooltipItems) {
                                if (!tooltipItems.length) return [];
                                const dataIndex = tooltipItems[0].dataIndex;
                                const cKey = clusterKeys[dataIndex];
                                const props = clusterPropertiesMap[cKey];
                                if (!props || props.length === 0) return [];
                                return ['', 'Properties:'].concat(props.map(function (p) { return '  • ' + p; }));
                            }
                        }
                    }
                },
                scales: {
                    x: {
                        title: { display: true, text: 'Cluster' }
                    },
                    y: {
                        beginAtZero: true,
                        title: { display: true, text: yLabel }
                    }
                }
            }
        });
        requestAnimationFrame(function () {
            if (analysisChartInstance) analysisChartInstance.resize();
        });
    } else {
        chartWrap.innerHTML = '<p style="padding:12px;color:#666;">Chart could not load. Check that Chart.js is available.</p>';
    }

    lastAnalysisResult = { columnHeader: colNameRaw.trim(), op, clusterKeys, stats };
    const exportWrap = document.getElementById('analysisExportWrap');
    if (exportWrap) {
        exportWrap.style.display = 'flex';
    }

    const label = op === 'count' ? 'count (sum)' : 'average';
    showStatus(`Cluster-wise ${label} for "${colNameRaw}" computed.`, 'success');
}

function exportAnalysisExcel() {
    if (!lastAnalysisResult) {
        showStatus('Run analysis first.', 'error');
        return;
    }
    const { columnHeader, op, clusterKeys, stats } = lastAnalysisResult;
    const metricLabel = columnHeader + ' ' + (op === 'count' ? 'count' : 'average');
    const headers = ['Cluster', 'Members', metricLabel];
    const rows = clusterKeys.map(cKey => {
        const s = stats[cKey];
        const value = op === 'count' ? s.sum : (s.countNumeric > 0 ? s.sum / s.countNumeric : 0);
        return [cKey, s.members, op === 'average' ? (typeof value === 'number' ? value.toFixed(4) : value) : value];
    });
    const analysisSheetData = [headers, ...rows];

    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet(analysisSheetData);
    XLSX.utils.book_append_sheet(wb, ws1, 'Analysis');

    const clusterDescData = buildClusterDescriptionSheetData();
    if (clusterDescData && clusterDescData.length > 0) {
        const ws2 = XLSX.utils.aoa_to_sheet(clusterDescData);
        XLSX.utils.book_append_sheet(wb, ws2, 'Clusters and properties');
    }

    XLSX.writeFile(wb, 'cluster_analysis_export.xlsx');
    showStatus('Excel exported.', 'success');
}

function exportAnalysisImage() {
    if (!analysisChartInstance) {
        showStatus('Run analysis first to generate the chart.', 'error');
        return;
    }
    try {
        const canvas = analysisChartInstance.canvas;
        const dataUrl = typeof analysisChartInstance.toBase64Image === 'function'
            ? analysisChartInstance.toBase64Image('image/png')
            : canvas.toDataURL('image/png');
        const link = document.createElement('a');
        link.download = 'cluster_analysis_chart.png';
        link.href = dataUrl;
        link.click();
        showStatus('Image exported.', 'success');
    } catch (err) {
        showStatus('Export failed: ' + err.message, 'error');
    }
}

function getExportErrorMessage(err) {
    const data = err && err.response && err.response.data;
    if (!data) return err.message || 'Unknown error';
    // When using responseType: 'blob', errors may come back as Blob
    if (data instanceof Blob) return err.message || 'Export failed';
    return data.error || err.message || 'Export failed';
}

async function exportExcel() {
    if (!lastClusterResult) return;
    try {
        const payload = { ...lastClusterResult };
        if (currentRowLabels && Array.isArray(currentRowLabels) && currentRowLabels.length > 0) {
            payload.row_labels = currentRowLabels;
        }
        if (currentData && currentHeaders) {
            payload.matrix = currentData;
            payload.headers = currentHeaders;
        }
        const allClusters = buildAllRowClusterAssignments();
        payload.all_row_clusters = allClusters.map((cluster, originalIdx) => ({
            id: getDisplayIdFromOriginalIndex(originalIdx),
            cluster
        }));
        const response = await axios.post(`${API_BASE}/api/export/excel`, payload, {
            responseType: 'blob'
        });
        const url = URL.createObjectURL(response.data);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'clustering_results.xlsx';
        a.click();
        URL.revokeObjectURL(url);
        showStatus('Excel exported successfully', 'success');
    } catch (err) {
        showStatus('Export failed: ' + getExportErrorMessage(err), 'error');
    }
}

async function exportImage() {
    if (!lastClusterResult) return;
    try {
        const payload = {
            nodes: lastClusterResult.nodes,
            edges: lastClusterResult.edges
        };
        if (currentRowLabels && Array.isArray(currentRowLabels) && currentRowLabels.length > 0) {
            payload.row_labels = currentRowLabels;
        }
        const response = await axios.post(`${API_BASE}/api/export/image`, payload, {
            responseType: 'blob'
        });
        const url = URL.createObjectURL(response.data);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'clustering_graph.png';
        a.click();
        URL.revokeObjectURL(url);
        showStatus('Image exported successfully', 'success');
    } catch (err) {
        showStatus('Export failed: ' + getExportErrorMessage(err), 'error');
    }
}
