# KNN + Louvain Clustering Web App

A full-stack web application for performing KNN (K-Nearest Neighbors) graph construction and Louvain community detection clustering on multihot matrix data.

## Features

- **File Upload**: Upload Excel (.xlsx) files containing multihot matrices (0s and 1s)
- **Interactive K Selection**: Adjustable slider to set the number of nearest neighbors (K)
- **Real-time Clustering**: Perform KNN + Louvain clustering with live results
- **Interactive Visualization**: Beautiful graph visualization using Cytoscape.js
- **Cluster Analysis**: Nodes colored by cluster with clickable information
- **Modularity Score**: Display the Louvain modularity score for clustering quality
- **Toggle Controls**: Show/hide edges and node labels for better visualization

## Technologies Used

### Backend
- **Flask**: Python web framework
- **scikit-learn**: Data preprocessing and KNN operations
- **NetworkX**: Graph operations
- **python-louvain**: Community detection algorithm
- **pandas**: Data manipulation
- **openpyxl**: Excel file reading

### Frontend
- **HTML5/CSS3**: Modern responsive design
- **JavaScript (ES6+)**: Interactive functionality
- **Cytoscape.js**: Graph visualization library
- **xlsx.js**: Excel file parsing
- **Axios**: HTTP client for API calls

## Installation & Setup

1. **Install Python dependencies**:
   ```bash
   pip install -r requirements.txt
   ```

2. **Start the Flask backend**:
   ```bash
   python app.py
   ```
   The backend will run on `http://localhost:5000`

3. **Open the frontend**:
   - Open `index.html` in your web browser
   - Or serve it using a local web server

## Usage

1. **Prepare your data**: Create an Excel file with a multihot matrix (containing only 0s and 1s)
2. **Upload the file**: Use the file upload area to select your Excel file
3. **Set K value**: Adjust the slider to choose the number of nearest neighbors
4. **Run clustering**: Click "Run Clustering" to process your data
5. **Explore results**: 
   - View the interactive graph with nodes colored by cluster
   - Click on nodes to see detailed information
   - Use toggle buttons to show/hide edges and labels
   - Check the modularity score for clustering quality

## Algorithm Details

The application implements the following pipeline:

1. **Data Normalization**: Each row is normalized using the formula:
   ```
   X = scale(X, axis=1) / sqrt(X.shape[1])
   ```

2. **Cosine Similarity**: Euclidean distances are converted to cosine similarities

3. **KNN Graph Construction**: A K-nearest neighbors graph is built from the similarity matrix

4. **Louvain Clustering**: Community detection is performed using the Louvain algorithm

5. **Visualization**: Results are displayed as an interactive graph with:
   - Nodes colored by cluster assignment
   - Edges representing KNN connections
   - Modularity score indicating clustering quality

## File Structure

```
├── app.py              # Flask backend application
├── index.html          # Frontend HTML interface
├── script.js           # Frontend JavaScript functionality
├── requirements.txt    # Python dependencies
└── README.md          # This file
```

## API Endpoints

### POST /api/cluster
Performs KNN + Louvain clustering on uploaded data.

**Request Body**:
```json
{
  "matrix": [[0,1,0,1], [1,0,1,0], ...],
  "k": 5
}
```

**Response**:
```json
{
  "nodes": [{"id": "0", "cluster": 0}, ...],
  "edges": [{"source": "0", "target": "1", "weight": 0.8}, ...],
  "modularity": 0.4567,
  "num_clusters": 3
}
```

## Troubleshooting

- **File upload issues**: Ensure your Excel file contains only 0s and 1s
- **K value too large**: Reduce K if it's larger than the number of rows in your matrix
- **CORS errors**: Make sure the Flask backend is running on localhost:5000
- **Visualization not loading**: Check browser console for JavaScript errors

## License

This project is open source and available under the MIT License.
