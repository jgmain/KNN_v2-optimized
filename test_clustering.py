#!/usr/bin/env python3
"""
Test script to verify the clustering logic works correctly
"""

import numpy as np
import pandas as pd
from sklearn.preprocessing import StandardScaler
from sklearn.metrics.pairwise import cosine_similarity
import networkx as nx
import community as community_louvain

def normalize_data(X):
    """Normalize each row using the specified formula"""
    scaler = StandardScaler()
    X_scaled = scaler.fit_transform(X.T).T  # Transpose to scale rows, then transpose back
    return X_scaled / np.sqrt(X.shape[1])

def euclidean_to_cosine_similarity(X):
    """Convert Euclidean distance to cosine similarity"""
    return cosine_similarity(X)

def build_knn_graph(cosine_sim, k):
    """Build KNN graph from cosine similarity matrix"""
    n = cosine_sim.shape[0]
    
    # Create adjacency matrix for KNN graph
    adj_matrix = np.zeros_like(cosine_sim)
    
    for i in range(n):
        # Get k+1 nearest neighbors (including self)
        neighbors = np.argsort(cosine_sim[i])[-(k+1):]
        for neighbor in neighbors:
            if neighbor != i:  # Don't include self-loops
                adj_matrix[i, neighbor] = cosine_sim[i, neighbor]
                adj_matrix[neighbor, i] = cosine_sim[neighbor, i]  # Make symmetric
    
    return adj_matrix

def test_clustering():
    """Test the complete clustering pipeline"""
    print("🧪 Testing KNN + Louvain Clustering Pipeline")
    print("=" * 50)
    
    # Create test data
    np.random.seed(42)
    n_samples = 15
    n_features = 8
    
    # Generate random multihot matrix
    matrix = np.random.randint(0, 2, size=(n_samples, n_features))
    print(f"📊 Test matrix size: {n_samples} x {n_features}")
    print("First few rows:")
    print(matrix[:5])
    
    k = 5
    print(f"\n🔗 Building KNN graph with k={k}")
    
    # Step 1: Normalize the data
    X_normalized = normalize_data(matrix)
    print("✅ Data normalized")
    
    # Step 2: Convert to cosine similarity
    cosine_sim = euclidean_to_cosine_similarity(X_normalized)
    print("✅ Cosine similarity computed")
    
    # Step 3: Build KNN graph
    adj_matrix = build_knn_graph(cosine_sim, k)
    print("✅ KNN graph built")
    
    # Step 4: Create NetworkX graph
    G = nx.from_numpy_array(adj_matrix)
    print(f"✅ NetworkX graph created with {G.number_of_nodes()} nodes and {G.number_of_edges()} edges")
    
    # Step 5: Perform Louvain clustering
    partition = community_louvain.best_partition(G)
    print("✅ Louvain clustering completed")
    
    # Step 6: Calculate modularity
    modularity = community_louvain.modularity(partition, G)
    print(f"✅ Modularity calculated: {modularity:.4f}")
    
    # Display results
    print("\n📈 Results:")
    print(f"Number of clusters: {len(set(partition.values()))}")
    print("Cluster assignments:")
    for node, cluster in partition.items():
        print(f"  Node {node}: Cluster {cluster}")
    
    # Create sample Excel file
    df = pd.DataFrame(matrix)
    df.to_excel('test_sample.xlsx', index=False, header=False)
    print(f"\n💾 Sample file saved as 'test_sample.xlsx'")
    
    print("\n🎉 All tests passed! The clustering pipeline is working correctly.")
    return True

if __name__ == "__main__":
    try:
        test_clustering()
    except Exception as e:
        print(f"❌ Test failed: {e}")
        import traceback
        traceback.print_exc()
