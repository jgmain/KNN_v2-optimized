from collections import Counter
from io import BytesIO
from flask import Flask, request, jsonify, send_from_directory, send_file
from flask_cors import CORS
import numpy as np
from sklearn.preprocessing import StandardScaler
from sklearn.metrics.pairwise import cosine_similarity
import networkx as nx
import igraph as ig
import pandas as pd
import math
import statistics

app = Flask(__name__)
CORS(app)


def oe_representative_count_threshold(cluster_size):
    """min count in cluster for a feature to be considered for O/E ranking (representative)."""
    return max(5, math.ceil(0.05 * cluster_size))


def normalize_data(X):
    """Row-normalize: z-score each row then divide by sqrt(n_features)."""
    scaler = StandardScaler()
    X_scaled = scaler.fit_transform(X.T).T
    return X_scaled / np.sqrt(X.shape[1])


def euclidean_to_cosine_similarity(X):
    """Pairwise cosine similarity matrix."""
    return cosine_similarity(X)


def build_knn_graph(cosine_sim, k):
    """Build symmetric KNN adjacency.

    Mirrors the original per-row behavior exactly (np.argsort ascending,
    take the last k+1 indices) but runs the sort vectorized in C.
    Ties are resolved the same way as numpy's default argsort so results
    match the previous implementation bit-for-bit.
    """
    n = cosine_sim.shape[0]
    if n == 0 or k <= 0:
        return np.zeros_like(cosine_sim)

    take = min(k + 1, n)
    top_idx = np.argsort(cosine_sim, axis=1)[:, -take:]
    rows = np.repeat(np.arange(n), take)
    cols = top_idx.ravel()
    mask = rows != cols  # drop self-loops
    rows, cols = rows[mask], cols[mask]

    adj = np.zeros_like(cosine_sim)
    # Mirror both (i,j) and (j,i) directly — matches the original scalar
    # implementation bit-for-bit, including negative similarities that
    # downstream edge extraction discards via its `> 0` filter.
    adj[rows, cols] = cosine_sim[rows, cols]
    adj[cols, rows] = cosine_sim[cols, rows]
    return adj


def _to_numeric_matrix(matrix):
    """Coerce client-supplied matrix to a 2D float array in [0, 1].

    Preserves continuous [0, 1] feature values (e.g. proportion-valued
    columns like 'nmpi') rather than silently binarizing them to 0/1. For
    purely binary data the result is identical to the old binary matrix,
    so downstream sum-based counts match the previous count-of-1s behavior
    exactly.
    """
    try:
        arr = np.asarray(matrix)
    except Exception:
        return None
    if arr.ndim != 2 or arr.size == 0:
        return None
    # Accept numeric or string numeric cells.
    if arr.dtype.kind in ('i', 'u', 'b', 'f'):
        num = arr.astype(np.float64, copy=False)
    else:
        # Fall back to element-wise parsing for object/string arrays.
        num = np.zeros(arr.shape, dtype=np.float64)
        it = np.nditer(arr, flags=['multi_index', 'refs_ok'])
        while not it.finished:
            raw = arr[it.multi_index]
            try:
                num[it.multi_index] = float(raw)
            except (TypeError, ValueError):
                num[it.multi_index] = 0.0
            it.iternext()
    # Zero out NaNs and clip to the valid range so sums stay well-behaved.
    num = np.where(np.isfinite(num), num, 0.0)
    np.clip(num, 0.0, 1.0, out=num)
    return num


def _compute_cluster_stats(matrix, nodes, headers):
    """Single pass over the matrix to derive everything cluster+feature based.

    Returns dict with:
      - M: (n_rows, n_features) float64 ndarray, values in [0, 1]
      - n_features: int
      - headers_list: headers truncated to n_features
      - global_counts: (n_features,) ndarray of SUMS (float; equals the
        count of 1s for purely binary data)
      - cluster_ids: sorted list[int]
      - members: dict[cid] -> int
      - counts: dict[cid] -> ndarray (n_features,) of SUMS (float)
    """
    if matrix is None or headers is None or nodes is None:
        return None
    M = _to_numeric_matrix(matrix)
    if M is None:
        return None
    n_rows = M.shape[0]
    n_features = min(len(headers), M.shape[1])
    if n_features == 0 or n_rows == 0:
        return None
    M = M[:, :n_features]
    headers_list = list(headers[:n_features])

    # Collect row indices per cluster in one pass
    cluster_to_rows = {}
    for n in nodes:
        cid = n['cluster']
        raw_id = n['id']
        idx = int(raw_id) if isinstance(raw_id, str) else raw_id
        if 0 <= idx < n_rows:
            cluster_to_rows.setdefault(cid, []).append(idx)

    cluster_ids = sorted(cluster_to_rows.keys())
    global_counts = M.sum(axis=0)
    counts = {}
    members = {}
    for cid in cluster_ids:
        idx_arr = np.asarray(cluster_to_rows[cid], dtype=np.intp)
        members[cid] = int(idx_arr.size)
        counts[cid] = M[idx_arr].sum(axis=0)

    return {
        'M': M,
        'n_features': n_features,
        'headers_list': headers_list,
        'global_counts': global_counts,
        'cluster_ids': cluster_ids,
        'members': members,
        'counts': counts,
    }


def _feature_oe_rows_from_stats(stats):
    """Per (cluster, feature) O/E rows with top-3 ranking per cluster."""
    if not stats:
        return []
    n_features = stats['n_features']
    headers_list = stats['headers_list']
    global_counts = stats['global_counts']
    cluster_ids = stats['cluster_ids']
    members = stats['members']
    counts = stats['counts']
    n_rows_total = stats['M'].shape[0]
    global_prop = (global_counts / n_rows_total) if n_rows_total > 0 else np.zeros(n_features)

    out = []
    # Track rows by (cid, j) so we can assign top-3 ranks after computing O/E.
    ranking_input = {cid: [] for cid in cluster_ids}

    for cid in cluster_ids:
        n_members = members.get(cid, 0)
        feat_counts = counts.get(cid)
        if feat_counts is None:
            feat_counts = np.zeros(n_features, dtype=np.float64)
        thr = oe_representative_count_threshold(n_members)
        for j in range(n_features):
            # "count" is now a SUM of feature values across cluster members.
            # For binary 0/1 data this equals the count of 1s (integer); for
            # continuous [0, 1] data it is a float (e.g. sum of nmpi values).
            count = float(feat_counts[j])
            obs = (count / n_members) if n_members > 0 else 0.0
            exp = float(global_prop[j])
            oe = (obs / exp) if exp > 0 else None
            # If the sum is integer-valued (binary data), emit it as an int
            # so the Excel column stays visually identical to before.
            if abs(count - round(count)) < 1e-9:
                count_out = int(round(count))
            else:
                count_out = round(count, 4)
            row = {
                'Cluster': cid,
                'Members': n_members,
                'Representative min count': thr,
                'Feature': headers_list[j],
                'Count in cluster': count_out,
                'Observed proportion': obs,
                'Expected proportion (global)': exp,
                'O/E ratio': oe,
                'Top O/E rank': '',
            }
            out.append(row)
            if oe is not None and count >= thr:
                ranking_input[cid].append(row)

    for cid in cluster_ids:
        ranked = sorted(
            ranking_input[cid],
            key=lambda r: (-r['O/E ratio'], -r['Count in cluster']),
        )
        for rank, r in enumerate(ranked[:3], start=1):
            r['Top O/E rank'] = rank
    return out


def _oe_summary_rows_from_stats(stats):
    """One row per cluster: aggregate O/E stats over representative features."""
    if not stats:
        return []
    oe_rows = _feature_oe_rows_from_stats(stats)
    if not oe_rows:
        return []

    cluster_ids = stats['cluster_ids']
    members = stats['members']
    by_cluster = {cid: [] for cid in cluster_ids}
    for r in oe_rows:
        if r['O/E ratio'] is None:
            continue
        by_cluster[r['Cluster']].append(r)

    out = []
    for cid in cluster_ids:
        n_members = members.get(cid, 0)
        thr = oe_representative_count_threshold(n_members)
        rows = [r for r in by_cluster[cid] if r['Count in cluster'] >= thr]
        if not rows:
            out.append({
                'Cluster': cid,
                'Members': n_members,
                'Representative count threshold': thr,
                'Features with O/E (representative)': 0,
                'Mean O/E': None,
                'Median O/E': None,
                'Stdev O/E': None,
                'Max O/E': None,
                'Max O/E feature': '',
                'Min O/E': None,
                'Min O/E feature': '',
                '# O/E > 1': 0,
                '# O/E < 1': 0,
                '# O/E >= 2': 0,
            })
            continue
        oes = [r['O/E ratio'] for r in rows]
        n_valid = len(oes)
        mean_oe = statistics.mean(oes)
        median_oe = statistics.median(oes)
        stdev_oe = statistics.stdev(oes) if n_valid > 1 else 0.0
        max_r = max(rows, key=lambda r: (r['O/E ratio'], r['Count in cluster']))
        min_r = min(rows, key=lambda r: (r['O/E ratio'], -r['Count in cluster']))
        n_enriched = sum(1 for x in oes if x > 1)
        n_depleted = sum(1 for x in oes if x < 1)
        n_ge2 = sum(1 for x in oes if x >= 2)
        out.append({
            'Cluster': cid,
            'Members': rows[0]['Members'],
            'Representative count threshold': thr,
            'Features with O/E (representative)': n_valid,
            'Mean O/E': mean_oe,
            'Median O/E': median_oe,
            'Stdev O/E': stdev_oe,
            'Max O/E': max_r['O/E ratio'],
            'Max O/E feature': max_r['Feature'],
            'Min O/E': min_r['O/E ratio'],
            'Min O/E feature': min_r['Feature'],
            '# O/E > 1': n_enriched,
            '# O/E < 1': n_depleted,
            '# O/E >= 2': n_ge2,
        })
    return out


# Backwards-compatible wrappers
def compute_feature_oe_rows(matrix, nodes, headers):
    return _feature_oe_rows_from_stats(_compute_cluster_stats(matrix, nodes, headers))


def compute_oe_summary_rows(matrix, nodes, headers):
    return _oe_summary_rows_from_stats(_compute_cluster_stats(matrix, nodes, headers))


@app.route('/api/cluster', methods=['POST'])
def cluster_data():
    try:
        data = request.get_json()

        if 'matrix' not in data or 'k' not in data:
            return jsonify({'error': 'Missing matrix or k parameter'}), 400

        matrix = np.asarray(data['matrix'], dtype=float)
        k = int(data['k'])

        if matrix.shape[0] < k + 1:
            return jsonify({'error': f'K value {k} is too large for matrix with {matrix.shape[0]} rows'}), 400

        X_normalized = normalize_data(matrix)
        cosine_sim = euclidean_to_cosine_similarity(X_normalized)

        # All-zero rows have undefined cosine similarity (sklearn returns 0 to
        # everything, including other zero rows). Without this, each zero row
        # ends up with no neighbors and becomes its own singleton cluster.
        # Force the zero×zero block to 1 so all zero rows group together,
        # while leaving zero-vs-nonzero similarities at 0.
        zero_mask = ~np.any(matrix != 0, axis=1)
        if zero_mask.any():
            zero_idx = np.where(zero_mask)[0]
            cosine_sim[np.ix_(zero_idx, zero_idx)] = 1.0

        adj_matrix = build_knn_graph(cosine_sim, k)

        # Extract undirected edges (i<j) via upper triangle — vectorized.
        iu, ju = np.triu_indices(adj_matrix.shape[0], k=1)
        w = adj_matrix[iu, ju]
        mask = w > 0
        edges_arr = list(zip(iu[mask].tolist(), ju[mask].tolist()))
        weights = w[mask].tolist()

        g = ig.Graph(n=adj_matrix.shape[0], edges=edges_arr, directed=False)
        g.es["weight"] = weights

        louvain_partition = g.community_multilevel(weights=g.es["weight"])
        modularity = g.modularity(louvain_partition)

        partition = {i: cid for i, cid in enumerate(louvain_partition.membership)}

        # Renumber clusters by size, largest = 0
        cluster_sizes = Counter(partition.values())
        size_to_old_id = sorted(cluster_sizes.items(), key=lambda x: -x[1])
        old_to_new = {old_id: new_id for new_id, (old_id, _) in enumerate(size_to_old_id)}
        partition = {i: old_to_new[partition[i]] for i in partition}

        nodes = [{'id': str(node_id), 'cluster': cluster_id}
                 for node_id, cluster_id in partition.items()]

        edges_out = [
            {'source': str(e.source), 'target': str(e.target), 'weight': float(e["weight"])}
            for e in g.es
        ]

        return jsonify({
            'nodes': nodes,
            'edges': edges_out,
            'modularity': float(modularity),
            'num_clusters': len(set(partition.values()))
        })

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/api/export/excel', methods=['POST'])
def export_excel():
    try:
        data = request.get_json()
        if not data or 'nodes' not in data:
            return jsonify({'error': 'Missing nodes in request'}), 400
        nodes = data['nodes']
        modularity = data.get('modularity')
        num_clusters = data.get('num_clusters')
        row_labels = data.get('row_labels')

        # Build node table. When all_row_clusters is provided, preserve original row order
        # (including invalid rows as "NA"); otherwise fall back to clustered nodes only.
        all_row_clusters = data.get('all_row_clusters')
        rows = []
        if isinstance(all_row_clusters, list) and len(all_row_clusters) > 0:
            for item in all_row_clusters:
                rows.append({
                    'ID': item.get('id'),
                    'Cluster': item.get('cluster', 'NA')
                })
        else:
            for n in nodes:
                idx = int(n['id']) if isinstance(n['id'], str) else n['id']
                row = {'Cluster': n['cluster']}
                if row_labels and isinstance(row_labels, list) and 0 <= idx < len(row_labels) and row_labels[idx] is not None:
                    row['ID'] = row_labels[idx]
                else:
                    row['ID'] = idx
                rows.append(row)
        df_nodes = pd.DataFrame(rows, columns=['ID', 'Cluster'])

        cluster_sizes = Counter(n['cluster'] for n in nodes)
        summary_rows = [
            {'Metric': 'Modularity', 'Value': modularity},
            {'Metric': 'Number of clusters', 'Value': num_clusters},
        ]
        for cid in sorted(cluster_sizes.keys()):
            summary_rows.append({'Metric': f'Cluster {cid} size', 'Value': cluster_sizes[cid]})
        df_summary = pd.DataFrame(summary_rows)

        # Compute cluster/feature stats once; reuse for all downstream sheets.
        matrix = data.get('matrix')
        headers = data.get('headers')
        stats = None
        if matrix is not None and headers is not None and len(headers) > 0 and len(matrix) == len(nodes):
            stats = _compute_cluster_stats(matrix, nodes, headers)

        df_cluster_props = None
        if stats:
            n_features = stats['n_features']
            max_prop_columns = min(n_features, 100)
            headers_list = stats['headers_list']
            rows_cp = []
            for cid in stats['cluster_ids']:
                counts_arr = stats['counts'][cid]
                n_members = stats['members'][cid]
                if n_members > 0:
                    proportions = counts_arr / n_members
                else:
                    proportions = np.zeros_like(counts_arr, dtype=float)
                # Sort by proportion desc, then raw count desc; keep only columns with count>0.
                order = np.lexsort((-counts_arr, -proportions))
                ranked = [j for j in order.tolist() if counts_arr[j] > 0]
                top_headers = [headers_list[j] for j in ranked[:max_prop_columns]]
                row_dict = {'Cluster': cid, 'Members': n_members}
                for k, name in enumerate(top_headers, start=1):
                    row_dict[f'Property {k}'] = name
                for k in range(len(top_headers) + 1, max_prop_columns + 1):
                    row_dict[f'Property {k}'] = ''
                rows_cp.append(row_dict)
            col_order = ['Cluster', 'Members'] + [f'Property {k}' for k in range(1, max_prop_columns + 1)]
            df_cluster_props = pd.DataFrame(rows_cp, columns=col_order)

        df_feature_oe = None
        df_oe_summary = None
        if stats:
            oe_rows = _feature_oe_rows_from_stats(stats)
            if oe_rows:
                df_feature_oe = pd.DataFrame(oe_rows)
            summary_rows = _oe_summary_rows_from_stats(stats)
            if summary_rows:
                df_oe_summary = pd.DataFrame(summary_rows)

        buffer = BytesIO()
        with pd.ExcelWriter(buffer, engine='openpyxl') as writer:
            df_nodes.to_excel(writer, sheet_name='Clustering', index=False)
            df_summary.to_excel(writer, sheet_name='Summary', index=False)
            if df_cluster_props is not None:
                df_cluster_props.to_excel(writer, sheet_name='Clusters and properties', index=False)
            if df_oe_summary is not None:
                df_oe_summary.to_excel(writer, sheet_name='O_E summary', index=False)
            if df_feature_oe is not None:
                df_feature_oe.to_excel(writer, sheet_name='O_E by feature', index=False)
        buffer.seek(0)
        return send_file(
            buffer,
            mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            as_attachment=True,
            download_name='clustering_results.xlsx'
        )
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/api/export/image', methods=['POST'])
def export_image():
    try:
        import matplotlib
        matplotlib.use('Agg')
        import matplotlib.pyplot as plt

        data = request.get_json()
        if not data or 'nodes' not in data or 'edges' not in data:
            return jsonify({'error': 'Missing nodes or edges in request'}), 400
        nodes = data['nodes']
        edges = data['edges']
        row_labels = data.get('row_labels')

        G = nx.Graph()
        id_to_cluster = {n['id']: n['cluster'] for n in nodes}
        for n in nodes:
            G.add_node(n['id'])
        for e in edges:
            G.add_edge(e['source'], e['target'], weight=e.get('weight', 1))

        pos = nx.spring_layout(G, k=1.5, iterations=50, seed=42)

        cluster_colors_hex = [
            '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4', '#FFEAA7',
            '#DDA0DD', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E9',
            '#F8C471', '#82E0AA', '#F1948A', '#85C1E9', '#D7BDE2'
        ]
        node_colors = [cluster_colors_hex[id_to_cluster.get(str(n), 0) % len(cluster_colors_hex)] for n in G.nodes()]

        if row_labels and isinstance(row_labels, list):
            labels = {}
            for node_key in G.nodes():
                idx = int(node_key) if isinstance(node_key, str) else node_key
                if 0 <= idx < len(row_labels) and row_labels[idx] is not None:
                    labels[node_key] = str(row_labels[idx])
                else:
                    labels[node_key] = str(node_key)
        else:
            labels = {n: str(n) for n in G.nodes()}

        fig, ax = plt.subplots(figsize=(12, 10))
        nx.draw_networkx_edges(G, pos, alpha=0.4, ax=ax)
        nx.draw_networkx_nodes(G, pos, node_color=node_colors, node_size=80, ax=ax)
        nx.draw_networkx_labels(G, pos, labels=labels, font_size=6, ax=ax)
        ax.set_axis_off()
        plt.tight_layout()

        buffer = BytesIO()
        plt.savefig(buffer, format='png', dpi=150, bbox_inches='tight', facecolor='white')
        plt.close()
        buffer.seek(0)
        return send_file(buffer, mimetype='image/png', as_attachment=True, download_name='clustering_graph.png')
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/')
def index():
    return send_from_directory('.', 'index.html')


@app.route('/<path:filename>')
def static_files(filename):
    return send_from_directory('.', filename)


if __name__ == '__main__':
    app.run(debug=True, port=5001)
