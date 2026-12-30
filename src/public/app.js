let hashrateChart;
let isLoading = false;
let activityLog = [];
let previousTelemetryData = null; // Track previous telemetry for activity comparison

// Escape API-supplied values before interpolating into innerHTML templates (XSS).
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Health status update function
function updateHealthStatus(isHealthy, message, hasWarnings = false) {
    const healthIndicator = document.getElementById('health-indicator');
    const healthText = document.getElementById('health-status-text');
    
    // Remove all status classes
    healthIndicator.classList.remove('healthy', 'warning', 'error', 'checking');
    
    if (isHealthy === null) {
        // Checking state
        healthIndicator.classList.add('checking');
        healthIndicator.innerHTML = `
            <i class="fas fa-spinner fa-spin"></i>
            <span id="health-status-text">Checking health...</span>
        `;
    } else if (isHealthy && !hasWarnings) {
        // Healthy state
        healthIndicator.classList.add('healthy');
        healthIndicator.innerHTML = `
            <i class="fas fa-heart-pulse"></i>
            <span id="health-status-text">${escapeHtml(message) || 'Healthy'}</span>
        `;
    } else if (isHealthy && hasWarnings) {
        // Warning state (running but with issues)
        healthIndicator.classList.add('warning');
        healthIndicator.innerHTML = `
            <i class="fas fa-exclamation-triangle"></i>
            <span id="health-status-text">${escapeHtml(message) || 'Running with warnings'}</span>
        `;
    } else {
        // Error state
        healthIndicator.classList.add('error');
        healthIndicator.innerHTML = `
            <i class="fas fa-heart-crack"></i>
            <span id="health-status-text">${escapeHtml(message) || 'Unhealthy'}</span>
        `;
    }
}

// Theme handling
function initTheme() {
    const savedTheme = localStorage.getItem('theme') || 'dark';
    
    // Use the correct class names that match theme.css
    document.documentElement.classList.remove('dark', 'light');
    document.documentElement.classList.add(savedTheme);
    
    // Also set body class for compatibility
    document.body.classList.remove('dark-mode', 'light-mode');
    document.body.classList.add(`${savedTheme}-mode`);
    
    const themeToggle = document.getElementById('theme-toggle');
    if (themeToggle) {
        themeToggle.innerHTML = `<i class="fas ${savedTheme === 'dark' ? 'fa-sun' : 'fa-moon'}"></i>`;
        
        // Add click event listener
        themeToggle.addEventListener('click', () => {
            const isDark = document.documentElement.classList.contains('dark');
            const newTheme = isDark ? 'light' : 'dark';
            
            // Toggle theme classes on documentElement (for CSS vars)
            document.documentElement.classList.remove('dark', 'light');
            document.documentElement.classList.add(newTheme);
            
            // Also toggle body classes for compatibility
            document.body.classList.remove('dark-mode', 'light-mode');
            document.body.classList.add(`${newTheme}-mode`);
            
            // Update button icon
            themeToggle.innerHTML = `<i class="fas ${newTheme === 'dark' ? 'fa-sun' : 'fa-moon'}"></i>`;
            
            // Save theme preference
            localStorage.setItem('theme', newTheme);
            
            // Update chart theme if it exists
            if (hashrateChart) {
                updateChartTheme();
            }
        });
    }
}

function getChartOptions() {
    const isDark = document.documentElement.classList.contains('dark');
    return {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
            legend: {
                display: false
            },
            tooltip: {
                mode: 'index',
                intersect: false,
                backgroundColor: isDark ? 'rgba(30, 31, 41, 0.9)' : 'rgba(255, 255, 255, 0.9)',
                titleColor: isDark ? '#ffffff' : '#333333',
                bodyColor: isDark ? '#ffffff' : '#333333',
                borderColor: '#98e05f',
                borderWidth: 1,
                callbacks: {
                    label: function(context) {
                        return `${formatHashrate(context.raw)}`;
                    }
                }
            }
        },
        scales: {
            x: {
                grid: {
                    color: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)'
                },
                ticks: {
                    color: isDark ? '#ffffff' : '#333333',
                    maxTicksLimit: 8
                }
            },
            y: {
                grid: {
                    color: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)'
                },
                ticks: {
                    color: isDark ? '#ffffff' : '#333333',
                    callback: function(value) {
                        return formatHashrate(value);
                    }
                }
            }
        },
        interaction: {
            mode: 'nearest',
            axis: 'x',
            intersect: false
        },
        animation: {
            duration: 750,
            easing: 'easeInOutQuart'
        }
    };
}

function updateChartTheme() {
    if (hashrateChart) {
        hashrateChart.options = getChartOptions();
        hashrateChart.update();
    }
}

function formatHashrate(hashrate) {
    const rate = parseFloat(hashrate);
    if (rate >= 1000000000) {
        return (rate / 1000000000).toFixed(2) + ' GH/s';
    } else if (rate >= 1000000) {
        return (rate / 1000000).toFixed(2) + ' MH/s';
    } else if (rate >= 1000) {
        return (rate / 1000).toFixed(2) + ' kH/s';
    } else {
        return rate.toFixed(2) + ' H/s';
    }
}

function updateHashrateChart(historicalData) {
    console.log('updateHashrateChart called with:', historicalData);
    
    if (!Array.isArray(historicalData)) {
        console.log('Historical data is not an array');
        historicalData = [];
    }
    
    if (historicalData.length === 0) {
        console.log('No historical data available');
        // Create empty chart with placeholder
        if (hashrateChart) {
            hashrateChart.destroy();
        }
        
        const ctx = document.getElementById('hashrateChart').getContext('2d');
        hashrateChart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: ['No data'],
                datasets: [{
                    label: 'Hashrate',
                    data: [0],
                    borderColor: '#98e05f',
                    backgroundColor: 'rgba(152, 224, 95, 0.1)',
                    tension: 0.4,
                    fill: true,
                    pointRadius: 2,
                    pointHoverRadius: 6,
                    pointBackgroundColor: '#98e05f',
                    pointBorderColor: '#ffffff',
                    pointBorderWidth: 2
                }]
            },
            options: getChartOptions()
        });
        return;
    }

    const sortedData = historicalData.sort((a, b) => a.timestamp - b.timestamp);
    const thirtyMinutesAgo = Date.now() / 1000 - (30 * 60);
    const recentData = sortedData.filter(item => item.timestamp > thirtyMinutesAgo);

    console.log('Filtered recent data:', recentData.length, 'points');

    const labels = recentData.map(item => {
        const date = new Date(item.timestamp * 1000);
        return date.toLocaleTimeString('en-US', { 
            hour: '2-digit', 
            minute: '2-digit',
            hour12: false 
        });
    });

    const hashrates = recentData.map(item => parseFloat(item.hashrate || 0));

    if (hashrateChart) {
        hashrateChart.destroy();
    }

    const ctx = document.getElementById('hashrateChart').getContext('2d');
    hashrateChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: labels,
            datasets: [{
                label: 'Hashrate',
                data: hashrates,
                borderColor: '#98e05f',
                backgroundColor: 'rgba(152, 224, 95, 0.1)',
                tension: 0.4,
                fill: true,
                pointRadius: 2,
                pointHoverRadius: 6,
                pointBackgroundColor: '#98e05f',
                pointBorderColor: '#ffffff',
                pointBorderWidth: 2
            }]
        },
        options: getChartOptions()
    });
}

function showLoading() {
    document.getElementById('loading-state').style.display = 'flex';
    document.getElementById('error-state').style.display = 'none';
    document.getElementById('dashboard-content').style.display = 'none';
}

function hideLoading() {
    document.getElementById('loading-state').style.display = 'none';
    document.getElementById('dashboard-content').style.display = 'block';
}

function showError(message) {
    document.getElementById('error-message').textContent = message;
    document.getElementById('error-state').style.display = 'block';
    document.getElementById('loading-state').style.display = 'none';
    document.getElementById('dashboard-content').style.display = 'none';
}

// Track telemetry-based activity updates to show real-time mining progress
function updateActivityFromTelemetry(currentData, previousData) {
    if (!currentData || !currentData.minerSoftware) return;
    
    const current = currentData.minerSoftware;
    const pool = currentData.pool || {};
    
    // Track new accepted shares
    if (previousData && previousData.minerSoftware) {
        const prev = previousData.minerSoftware;
        const prevPool = previousData.pool || {};
        
        // Check for new accepted shares
        if (current.acceptedShares > prev.acceptedShares) {
            const newShares = current.acceptedShares - prev.acceptedShares;
            const hashRateText = formatHashRate(current.hashrate);
            addActivity(`Share accepted: ${current.acceptedShares}/${current.acceptedShares + current.rejectedShares} - ${hashRateText}`, 'success');
        }
        
        // Check for new rejected shares
        if (current.rejectedShares > prev.rejectedShares) {
            const newRejects = current.rejectedShares - prev.rejectedShares;
            addActivity(`Share rejected: ${newRejects} new rejection(s)`, 'warning');
        }
        
        // Check for difficulty updates
        if (pool.difficulty && prevPool.difficulty && pool.difficulty !== prevPool.difficulty) {
            addActivity(`Difficulty updated: ${pool.difficulty}`, 'info');
        }
        
        // Check for mining status changes
        if (current.miningStatus !== prev.miningStatus) {
            if (current.miningStatus === 'active') {
                addActivity('Mining started', 'success');
            } else if (current.miningStatus === 'stopped') {
                addActivity('Mining stopped', 'info');
            }
        }
    }
}

// Helper function to format hash rate consistently
function formatHashRate(hashrate) {
    if (!hashrate || hashrate === 0) return '0 H/s';
    
    const units = ['H/s', 'kH/s', 'MH/s', 'GH/s'];
    let value = hashrate;
    let unitIndex = 0;
    
    while (value >= 1000 && unitIndex < units.length - 1) {
        value /= 1000;
        unitIndex++;
    }
    
    return `${value.toFixed(2)} ${units[unitIndex]}`;
}

function addActivity(message, type = 'info') {
    const activity = {
        timestamp: new Date(),
        message: message,
        type: type
    };
    activityLog.unshift(activity);
    activityLog = activityLog.slice(0, 10); // Keep only last 10 activities
    
    updateRecentActivity();
}

function updateRecentActivity() {
    const container = document.getElementById('recent-activity');
    container.innerHTML = '';
    
    if (activityLog.length === 0) {
        container.innerHTML = '<div class="activity-item">No recent activity</div>';
        return;
    }
    
    activityLog.forEach(activity => {
        const div = document.createElement('div');
        div.className = 'activity-item';
        
        const icon = {
            'info': 'fa-info-circle text-info',
            'success': 'fa-check-circle text-success',
            'warning': 'fa-exclamation-triangle text-warning',
            'error': 'fa-times-circle text-danger'
        }[activity.type] || 'fa-info-circle';
        
        div.innerHTML = `
            <i class="fas ${icon}"></i>
            <span>${escapeHtml(activity.message)}</span>
            <small class="text-muted float-end">${activity.timestamp.toLocaleTimeString()}</small>
        `;
        
        container.appendChild(div);
    });
}

async function fetchTelemetry() {
    if (isLoading) return;
    
    try {
        isLoading = true;
        
        const [telemetryResponse, historyResponse, healthResponse, statusResponse] = await Promise.all([
            fetch('/api/telemetry').catch(() => null),
            fetch('/api/telemetry/history').catch(() => null),
            fetch('/miner/health').catch(() => null),
            fetch('/miner/status').catch(() => null)
        ]);

        let telemetryData = null;
        let historyData = null;
        let healthData = null;
        let statusData = null;
        
        if (telemetryResponse && telemetryResponse.ok) {
            telemetryData = await telemetryResponse.json();
            console.log('Telemetry data received:', telemetryData);
        }
        
        if (historyResponse && historyResponse.ok) {
            historyData = await historyResponse.json();
            console.log('History data received:', historyData);
        } else {
            console.log('History response failed:', historyResponse?.status);
        }
        
        if (healthResponse && healthResponse.ok) {
            healthData = await healthResponse.json();
        }
        
        if (statusResponse && statusResponse.ok) {
            statusData = await statusResponse.json();
            console.log('Status data received:', statusData);
        }

        hideLoading();
        
        // Check if we have at least some data from endpoints
        const hasAnyData = telemetryData || statusData || healthData;
        
        if (telemetryData) {
            updateDashboard(telemetryData, healthData, statusData);
            // Removed redundant telemetry/status/hashrate logs - visible in dashboard
            
            // Update chart with historical data
            if (historyData && Array.isArray(historyData)) {
                console.log('Updating chart with', historyData.length, 'data points');
                updateHashrateChart(historyData);
                // Removed chart update activity log - redundant with visual chart
            } else {
                console.log('No historical data available for chart');
                // Create empty chart or show message
                updateHashrateChart([]);
            }
        } else if (statusData) {
            // If no telemetry data, try to use status data for basic info
            console.log('Using status data as fallback');
            updateDashboard(statusData, healthData, statusData);
            addActivity('Status data updated (limited telemetry available)', 'info');
        } else if (hasAnyData) {
            // We have some data but not the main endpoints - show partial info
            console.log('Limited data available');
            updateDashboard({status: 'unknown'}, healthData, statusData);
            addActivity('Limited data available - some endpoints may be unavailable', 'warning');
        } else {
            // Only show error if we can't connect to ANY endpoint
            showError('Unable to connect to the mining server. Please check if the application is running.');
            addActivity('Failed to connect to mining server', 'error');
        }
        
    } catch (error) {
        console.error('Failed to fetch data:', error);
        showError('Failed to load dashboard data. Please check your connection.');
        addActivity('Failed to fetch telemetry data', 'error');
    } finally {
        isLoading = false;
    }
}

function updateDashboard(data, healthData, statusData) {
    // Check if data exists - allow minimal data when miner is stopped
    if (!data) {
        console.error('No telemetry data available');
        // Don't show error if we have status data, just log it
        if (statusData) {
            console.log('Using status data only');
        } else {
            showError('No data available from the mining server');
            return;
        }
    }

    // Update health status
    if (healthData) {
        const hasWarnings = healthData.recentOutput && 
                           healthData.recentOutput.some(line => 
                               line && (line.includes('reject reason:') || line.includes('booooo')));
        
        updateHealthStatus(healthData.healthy, healthData.message, hasWarnings);
        
        // Log health changes
        const healthIndicator = document.getElementById('health-indicator');
        const previousHealthy = healthIndicator.getAttribute('data-healthy');
        const currentHealthy = healthData.healthy ? 'true' : 'false';
        
        if (previousHealthy && previousHealthy !== currentHealthy) {
            if (healthData.healthy) {
                addActivity('Miner health restored: ' + (healthData.message || 'Mining normally'), 'success');
            } else {
                addActivity('Miner health issue detected: ' + (healthData.message || 'Connection issues'), 'warning');
            }
        }
        
        // Store current health state
        healthIndicator.setAttribute('data-healthy', currentHealthy);
        
        // Process recent miner output for activity logging
        if (healthData.recentOutput && Array.isArray(healthData.recentOutput)) {
            const lastProcessedOutput = healthIndicator.getAttribute('data-last-output') || '';
            const recentOutputString = healthData.recentOutput.join('\n');
            
            if (lastProcessedOutput !== recentOutputString) {
                // Process each line for various miner events
                healthData.recentOutput.forEach(line => {
                    if (!line || line.trim() === '') return;
                    
                    // Look for new accepted shares
                    if (line.includes('accepted:')) {
                        const match = line.match(/accepted: (\d+\/\d+).*?(\d+\.\d+\s+[kmgKMG]?H\/s)/);
                        if (match) {
                            addActivity(`Share accepted: ${match[1]} - ${match[2]}`, 'success');
                        }
                    }
                    
                    // Look for rejected shares and rejection reasons
                    else if (line.includes('reject reason:')) {
                        const reasonMatch = line.match(/reject reason:\s*(.+)/);
                        if (reasonMatch) {
                            addActivity(`Share rejected: ${reasonMatch[1]}`, 'warning');
                        }
                    }
                    
                    // Look for "booooo" rejections (ccminer style)
                    else if (line.includes('booooo')) {
                        addActivity(`Share rejected (booooo)`, 'warning');
                    }
                    
                    // Look for miner startup/connection messages
                    else if (line.includes('Starting') || line.includes('starting')) {
                        if (line.includes('miner') || line.includes('mining')) {
                            addActivity(`🚀 ${line.trim()}`, 'info');
                        }
                    }
                    
                    // Look for pool connection events
                    else if (line.includes('Connected to') || line.includes('connecting to')) {
                        addActivity(`🌐 ${line.trim()}`, 'info');
                    }
                    
                    // Look for difficulty changes
                    else if (line.includes('difficulty') && (line.includes('set to') || line.includes('changed to'))) {
                        const diffMatch = line.match(/difficulty.*?(\d+\.?\d*[kKmMgGtT]?)/);
                        if (diffMatch) {
                            addActivity(`⚡ Difficulty updated: ${diffMatch[1]}`, 'info');
                        }
                    }
                    
                    // Look for algorithm or job notifications
                    else if (line.includes('new job') || line.includes('stratum job')) {
                        if (line.includes('diff')) {
                            const diffMatch = line.match(/diff\s+(\d+\.?\d*[kKmMgGtT]?)/);
                            if (diffMatch) {
                                addActivity(`📊 New mining job (diff: ${diffMatch[1]})`, 'info');
                            }
                        } else {
                            addActivity(`📊 New mining job received`, 'info');
                        }
                    }
                    
                    // Look for CPU/thread information
                    else if (line.includes('CPU') && (line.includes('thread') || line.includes('core'))) {
                        if (line.includes('started') || line.includes('activated')) {
                            addActivity(`💻 ${line.trim()}`, 'info');
                        }
                    }
                    
                    // Look for error messages
                    else if (line.toLowerCase().includes('error') || line.toLowerCase().includes('failed')) {
                        addActivity(`❌ ${line.trim()}`, 'error');
                    }
                    
                    // Look for warning messages
                    else if (line.toLowerCase().includes('warning') || line.toLowerCase().includes('warn')) {
                        addActivity(`⚠️ ${line.trim()}`, 'warning');
                    }
                });
                
                // Store the processed output
                healthIndicator.setAttribute('data-last-output', recentOutputString);
            }
        }
    } else {
        // No health data available - determine status based on available data
        const status = data?.status || statusData?.status || 'unknown';
        const shouldBeMining = statusData?.shouldBeMining;
        
        if (status === 'active' || status === 'running') {
            updateHealthStatus(true, 'Mining (status unknown)', false);
        } else if (status === 'stopped' && shouldBeMining === false) {
            // Miner is stopped but it's expected (outside mining schedule)
            updateHealthStatus(true, 'Stopped (outside mining schedule)', false);
        } else {
            updateHealthStatus(false, 'Stopped or disconnected', false);
        }
    }

    // Mining Status - handle both telemetry and status data formats
    let status = data.status || 'unknown';
    
    // If we have status data, use it for more accurate status
    if (statusData && statusData.status) {
        status = statusData.status === 'running' ? 'active' : 'stopped';
    }
    
    const statusIndicator = document.getElementById('status-indicator');
    
    // Track status changes for activity logging
    const previousStatus = statusIndicator.getAttribute('data-status');
    const currentStatus = status === 'active' ? 'Mining' : 'Stopped';
    
    // Log status changes
    if (previousStatus && previousStatus !== currentStatus) {
        const activityType = status === 'active' ? 'success' : 'warning';
        addActivity(`Mining status changed to: ${currentStatus}`, activityType);
    }
    
    // Update status indicator with benchmark integration
    if (statusIndicator) {
        const isBenchmark = statusData && statusData.benchmark === true;
        
        if (isBenchmark) {
            // Show benchmark mode with blue flask icon
            statusIndicator.className = 'status-indicator status-benchmark';
            statusIndicator.innerHTML = '<i class="fas fa-flask"></i>';
            statusIndicator.setAttribute('data-status', 'Benchmark Mode');
            
            // Log benchmark activation if this is a change
            const wasBenchmarkActive = statusIndicator.getAttribute('data-benchmark') === 'true';
            if (!wasBenchmarkActive) {
                addActivity('🧪 Benchmark mode activated - bypassing schedules', 'info');
                statusIndicator.setAttribute('data-benchmark', 'true');
            }
        } else {
            // Normal mining status with green/red circle
            statusIndicator.className = `status-indicator ${status === 'active' ? 'status-active' : 'status-inactive'}`;
            statusIndicator.innerHTML = ''; // Clear any icon content
            statusIndicator.setAttribute('data-status', currentStatus);
            
            // Log benchmark deactivation if this is a change
            const wasBenchmarkActive = statusIndicator.getAttribute('data-benchmark') === 'true';
            if (wasBenchmarkActive) {
                addActivity('Benchmark mode deactivated', 'info');
            }
            statusIndicator.setAttribute('data-benchmark', 'false');
        }
    }

    // Control buttons
    const startButton = document.getElementById('start-miner');
    const stopButton = document.getElementById('stop-miner');
    const restartButton = document.getElementById('restart-miner');
    
    // Determine if miner is active - check multiple sources for accuracy
    let isMinerActive = false;
    
    // Primary check: status data from the server
    if (statusData && statusData.status) {
        isMinerActive = statusData.status === 'running';
    } else if (data && data.status) {
        // Fallback to telemetry data
        isMinerActive = data.status === 'active';
    } else if (healthData && healthData.healthy && data.minerSoftware && data.minerSoftware.hashrate > 0) {
        // Last resort: check if we have hashrate data and miner is healthy
        isMinerActive = true;
    }
    
    const isBenchmark = statusData && statusData.benchmark === true;
    
    console.log(`Button state update: isMinerActive=${isMinerActive}, isBenchmark=${isBenchmark}, status=${status}, statusData.status=${statusData?.status}`);

    // Update button states - disable all controls during benchmark mode
    if (isBenchmark) {
        // During benchmark mode, disable all manual controls
        startButton.disabled = true;
        stopButton.disabled = true;
        restartButton.disabled = true;
        
        // Apply benchmark styling to indicate buttons are disabled
        startButton.style.background = 'linear-gradient(135deg, #6b7280, #4b5563)';
        startButton.style.color = '#9ca3af';
        startButton.style.border = 'none';
        startButton.title = 'Mining controls disabled during benchmark mode';
        
        stopButton.style.background = 'linear-gradient(135deg, #6b7280, #4b5563)';
        stopButton.style.color = '#9ca3af';
        stopButton.style.border = 'none';
        stopButton.title = 'Mining controls disabled during benchmark mode';
        
        restartButton.style.background = 'linear-gradient(135deg, #6b7280, #4b5563)';
        restartButton.style.color = '#9ca3af';
        restartButton.style.border = 'none';
        restartButton.title = 'Mining controls disabled during benchmark mode';
    } else {
        // Normal mode - enable controls based on mining status
        startButton.disabled = isMinerActive;  // Disable start when already running
        stopButton.disabled = !isMinerActive;  // Disable stop when not running
        restartButton.disabled = false;  // Restart is always available
        
        // Clear benchmark tooltips
        startButton.title = isMinerActive ? 'Mining is already running' : 'Start mining';
        stopButton.title = !isMinerActive ? 'Mining is not running' : 'Stop mining';
        restartButton.title = 'Restart mining process';
        
        // Apply gradient colors based on state
        if (isMinerActive) {
            // Mining is active - highlight start button with green gradient (active state)
            startButton.style.background = 'linear-gradient(135deg, var(--accent), #0de3ac)';
            startButton.style.color = 'white';
            startButton.style.border = 'none';
            startButton.style.opacity = '0.6';  // Make it look disabled
            
            // Reset stop button to default secondary style
            stopButton.style.background = '';
            stopButton.style.color = '';
            stopButton.style.border = '';
            stopButton.style.opacity = '1';
            
            // Reset restart button to default secondary style
            restartButton.style.background = '';
            restartButton.style.color = '';
            restartButton.style.border = '';
            restartButton.style.opacity = '1';
        } else {
            // Mining is stopped - highlight stop button with red gradient (stopped state)
            stopButton.style.background = 'linear-gradient(135deg, #ef4444, #dc2626)';
            stopButton.style.color = 'white';
            stopButton.style.border = 'none';
            stopButton.style.opacity = '0.6';  // Make it look disabled
            
            // Reset start button to default secondary style
            startButton.style.background = '';
            startButton.style.color = '';
            startButton.style.border = '';
            startButton.style.opacity = '1';
            
            // Reset restart button to default secondary style
            restartButton.style.background = '';
            restartButton.style.color = '';
            restartButton.style.border = '';
            restartButton.style.opacity = '1';
        }
    }

    // Mining metrics
    if (data.minerSoftware) {
        const hashrate = data.minerSoftware.hashrate || 0;
        const hashrateElement = document.getElementById('minerHashrate');
        const previousHashrate = hashrateElement.getAttribute('data-hashrate');
        
        hashrateElement.textContent = formatHashrate(hashrate);
        
        // Log significant hashrate changes
        if (previousHashrate && Math.abs(hashrate - parseFloat(previousHashrate)) > hashrate * 0.1) {
            const change = hashrate > parseFloat(previousHashrate) ? 'increased' : 'decreased';
            addActivity(`Hashrate ${change} to ${formatHashrate(hashrate)}`, 'info');
        }
        
        hashrateElement.setAttribute('data-hashrate', hashrate);
        
        document.getElementById('minerAlgorithm').textContent = data.minerSoftware.algorithm || 'N/A';
        document.getElementById('minerVersion').textContent = data.minerSoftware.version || 'N/A';
        document.getElementById('acceptedShares').textContent = data.minerSoftware.acceptedShares || 0;
        document.getElementById('rejectedShares').textContent = data.minerSoftware.rejectedShares || 0;
        document.getElementById('minerUptime').textContent = formatUptime(data.minerSoftware.uptime || 0);
        
        // Log rejected shares
        const rejectedShares = data.minerSoftware.rejectedShares || 0;
        const acceptedShares = data.minerSoftware.acceptedShares || 0;
        const previousRejected = document.getElementById('rejectedShares').getAttribute('data-rejected');
        const previousAccepted = document.getElementById('acceptedShares').getAttribute('data-accepted');
        
        if (previousRejected && rejectedShares > parseFloat(previousRejected)) {
            addActivity(`Rejected share detected (Total: ${rejectedShares})`, 'warning');
        }
        
        if (previousAccepted && acceptedShares > parseFloat(previousAccepted)) {
            const newAccepted = acceptedShares - parseFloat(previousAccepted);
            addActivity(`${newAccepted} new share(s) accepted (Total: ${acceptedShares})`, 'success');
        }
        
        document.getElementById('rejectedShares').setAttribute('data-rejected', rejectedShares);
        document.getElementById('acceptedShares').setAttribute('data-accepted', acceptedShares);
    }

    // Pool information
    if (data.pool) {
        document.getElementById('poolName').textContent = data.pool.name || 'N/A';
        document.getElementById('poolUrl').textContent = data.pool.url || 'N/A';
        
        const ping = data.pool.ping || 0;
        const pingElement = document.getElementById('poolPing');
        pingElement.textContent = `${ping} ms`;
        
        if (ping < 50) {
            pingElement.className = 'ping-indicator ping-good';
        } else if (ping < 150) {
            pingElement.className = 'ping-indicator ping-fair';
        } else {
            pingElement.className = 'ping-indicator ping-poor';
        }
    }

    // System information
    if (data.deviceInfo) {
        const deviceInfo = `${data.deviceInfo.hwBrand || ''} ${data.deviceInfo.hwModel || ''} - ${data.deviceInfo.os || ''}`.trim();
        document.getElementById('deviceInfo').textContent = deviceInfo || 'N/A';
        
        // CPU cores
        const cpuCoresContainer = document.getElementById('cpuCores');
        cpuCoresContainer.innerHTML = '';
        
        if (data.deviceInfo.cpuModel && Array.isArray(data.deviceInfo.cpuModel)) {
            data.deviceInfo.cpuModel.forEach((cpu, index) => {
                const coreDiv = document.createElement('div');
                coreDiv.className = `cpu-core ${cpu.hashrate > 0 ? 'active' : ''}`;
                coreDiv.textContent = `C${index}`;
                coreDiv.title = `Core ${index}: ${formatHashrate(cpu.hashrate || 0)}`;
                cpuCoresContainer.appendChild(coreDiv);
            });
        } else {
            for (let i = 0; i < (data.deviceInfo.cpuCount || 4); i++) {
                const coreDiv = document.createElement('div');
                coreDiv.className = 'cpu-core';
                coreDiv.textContent = `C${i}`;
                cpuCoresContainer.appendChild(coreDiv);
            }
        }
        
        // Temperature
        const temp = data.deviceInfo.cpuTemperature || 0;
        const tempElement = document.getElementById('cpuTemp');
        tempElement.textContent = `${temp}°C`;
        
        if (temp < 60) {
            tempElement.className = 'temp-value temp-normal';
        } else if (temp < 80) {
            tempElement.className = 'temp-value temp-warm';
        } else {
            tempElement.className = 'temp-value temp-hot';
        }
        
        // Memory
        const memoryUsed = (data.deviceInfo.totalMemory - data.deviceInfo.freeMemory) / (1024 * 1024 * 1024);
        const memoryTotal = data.deviceInfo.totalMemory / (1024 * 1024 * 1024);
        const memoryPercent = (memoryUsed / memoryTotal) * 100;
        
        document.getElementById('memoryUsage').textContent = `${memoryUsed.toFixed(1)} GB`;
        document.getElementById('memoryTotal').textContent = `${memoryTotal.toFixed(1)} GB`;
        document.getElementById('memoryPercent').textContent = `${memoryPercent.toFixed(1)}%`;
        
        const memoryProgress = document.getElementById('memoryProgress');
        memoryProgress.style.width = `${memoryPercent}%`;
        
        // Color coding for memory usage
        if (memoryPercent > 90) {
            memoryProgress.style.background = 'linear-gradient(90deg, #ef4444, #dc2626)';
        } else if (memoryPercent > 70) {
            memoryProgress.style.background = 'linear-gradient(90deg, #f59e0b, #d97706)';
        } else {
            memoryProgress.style.background = 'linear-gradient(90deg, var(--accent), #0de3ac)';
        }
        
        // Storage
        const storageUsed = (data.deviceInfo.totalStorage - data.deviceInfo.freeStorage) / (1024 * 1024 * 1024);
        const storageTotal = data.deviceInfo.totalStorage / (1024 * 1024 * 1024);
        const storagePercent = (storageUsed / storageTotal) * 100;
        
        document.getElementById('storageUsage').textContent = `${storageUsed.toFixed(1)} GB`;
        document.getElementById('storageTotal').textContent = `${storageTotal.toFixed(1)} GB`;
        document.getElementById('storagePercent').textContent = `${storagePercent.toFixed(1)}%`;
        
        const storageProgress = document.getElementById('storageProgress');
        storageProgress.style.width = `${storagePercent}%`;
        
        // Color coding for storage usage
        if (storagePercent > 90) {
            storageProgress.style.background = 'linear-gradient(90deg, #ef4444, #dc2626)';
        } else if (storagePercent > 70) {
            storageProgress.style.background = 'linear-gradient(90deg, #f59e0b, #d97706)';
        } else {
            storageProgress.style.background = 'linear-gradient(90deg, var(--accent), #0de3ac)';
        }
    }

    // Rig information from status data
    if (statusData && statusData.rigInfo) {
        document.getElementById('rigId').textContent = statusData.rigInfo.rigId || 'Unknown';
        document.getElementById('minerId').textContent = statusData.rigInfo.minerId || 'Unknown';
        document.getElementById('rigName').textContent = statusData.rigInfo.name || 'Unknown';
        document.getElementById('minerSoftwareName').textContent = statusData.rigInfo.minerSoftware || 'Unknown';
    }

    // Network information
    if (data.network) {
        document.getElementById('internalIp').textContent = data.network.primaryIp || 'N/A';
        document.getElementById('externalIp').textContent = data.network.externalIp || 'N/A';
        document.getElementById('gateway').textContent = data.network.gateway || 'N/A';
    }

    // Battery information
    if (data.battery) {
        const batteryPercent = data.battery.percentage || 0;
        const batteryFill = document.getElementById('batteryFill');
        const batteryPercentElement = document.getElementById('batteryPercent');
        const batteryStatus = document.getElementById('batteryStatus');
        const batteryHealth = document.getElementById('batteryHealth');
        
        batteryFill.style.width = `${batteryPercent}%`;
        batteryPercentElement.textContent = `${batteryPercent}%`;
        batteryStatus.textContent = data.battery.status || 'Unknown';
        batteryHealth.textContent = data.battery.health || 'Unknown';
        
        if (batteryPercent > 50) {
            batteryFill.style.background = 'linear-gradient(90deg, #22c55e, #16a34a)';
        } else if (batteryPercent > 20) {
            batteryFill.style.background = 'linear-gradient(90deg, #f59e0b, #d97706)';
        } else {
            batteryFill.style.background = 'linear-gradient(90deg, #ef4444, #dc2626)';
        }
    }

    // Schedules - use status data if available, otherwise fall back to data.schedules
    const scheduleData = statusData?.scheduleStatus || data.schedules;
    updateSchedules(scheduleData, statusData);
}

function updateSchedules(schedules, statusData) {
    const miningPeriods = document.getElementById('mining-periods');
    const restartSchedule = document.getElementById('restart-schedule');
    
    // Check if scheduled mining is enabled
    const schedulingEnabled = statusData?.scheduleStatus?.schedulingEnabled ?? 
                            schedules?.scheduledMining?.enabled ?? 
                            schedules?.mining?.enabled ?? 
                            false;
    
    // Mining periods - handle both old and new format
    if (!schedulingEnabled) {
        // If scheduling is disabled, show that mining is allowed at all times
        miningPeriods.innerHTML = `
            <div class="schedule-item schedule-disabled">
                <div class="d-flex justify-content-between align-items-center">
                    <div>
                        <strong><i class="fas fa-clock"></i> Mining Schedule</strong><br>
                        <small>Scheduled mining is disabled - mining allowed at all times</small>
                    </div>
                    <div class="text-sm">
                        <span class="text-success"><i class="fas fa-infinity"></i> Always Active</span>
                    </div>
                </div>
            </div>
        `;
    } else if (statusData && statusData.scheduleStatus && statusData.scheduleStatus.allPeriods) {
        // Use new format from status endpoint
        const allPeriods = statusData.scheduleStatus.allPeriods;
        if (allPeriods.length > 0) {
            miningPeriods.innerHTML = '';
            allPeriods.forEach(period => {
                const div = document.createElement('div');
                div.className = `schedule-item ${period.isActive ? 'schedule-active' : ''}`;
                div.innerHTML = `
                    <div class="d-flex justify-content-between align-items-center">
                        <div>
                            <strong>${escapeHtml(period.startTime)} - ${escapeHtml(period.endTime)}</strong><br>
                            <small>Days: ${period.days ? escapeHtml(period.days.join(', ')) : 'All days'}</small>
                        </div>
                        <div class="text-sm">
                            ${period.isActive ? 
                                '<span class="text-success"><i class="fas fa-play"></i> Active</span>' : 
                                '<span class="text-muted"><i class="fas fa-pause"></i> Inactive</span>'
                            }
                        </div>
                    </div>
                `;
                miningPeriods.appendChild(div);
            });
            
            // Add current status info
            if (statusData.scheduleStatus.schedulingEnabled) {
                const statusDiv = document.createElement('div');
                statusDiv.className = 'schedule-item';
                statusDiv.innerHTML = `
                    <div class="text-sm">
                        <i class="fas fa-clock"></i> Current: ${escapeHtml(statusData.scheduleStatus.currentDay)} ${escapeHtml(statusData.scheduleStatus.currentTime)}<br>
                        <i class="fas fa-info-circle"></i> Should mine: ${statusData.scheduleStatus.shouldMine ? 'Yes' : 'No'}
                    </div>
                `;
                miningPeriods.appendChild(statusDiv);
            }
        } else {
            miningPeriods.innerHTML = '<div class="text-muted">No mining periods configured</div>';
        }
    } else if (schedules && schedules.mining && schedules.mining.periods && schedules.mining.periods.length > 0) {
        // Use old format fallback
        miningPeriods.innerHTML = '';
        schedules.mining.periods.forEach(period => {
            const div = document.createElement('div');
            div.className = 'schedule-item';
            div.innerHTML = `
                <strong>${escapeHtml(period.start)} - ${escapeHtml(period.end)}</strong><br>
                <small>Days: ${period.days ? escapeHtml(period.days.join(', ')) : 'All days'}</small>
            `;
            miningPeriods.appendChild(div);
        });
    } else {
        miningPeriods.innerHTML = '<div class="text-muted">No mining periods configured</div>';
    }
    
    // Restart schedule - handle both old and new format
    if (statusData && statusData.scheduleStatus && statusData.scheduleStatus.restartTimes) {
        const restartTimes = statusData.scheduleStatus.restartTimes;
        if (restartTimes.length > 0) {
            restartSchedule.innerHTML = '';
            restartTimes.forEach(time => {
                const div = document.createElement('div');
                div.className = 'schedule-item';
                div.innerHTML = `
                    <div class="d-flex justify-content-between align-items-center">
                        <div><strong>Restart at ${escapeHtml(time)}</strong></div>
                        <div class="text-sm">
                            ${statusData.scheduleStatus.nextRestart ? 
                                `<span class="text-info"><i class="fas fa-clock"></i> Next: ${escapeHtml(statusData.scheduleStatus.nextRestart)}</span>` : 
                                '<span class="text-muted">Not scheduled</span>'
                            }
                        </div>
                    </div>
                `;
                restartSchedule.appendChild(div);
            });
        } else {
            restartSchedule.innerHTML = '<div class="text-muted">No restart schedule configured</div>';
        }
    } else if (schedules && schedules.restarts && schedules.restarts.length > 0) {
        // Use old format fallback
        restartSchedule.innerHTML = '';
        schedules.restarts.forEach(restart => {
            const div = document.createElement('div');
            div.className = 'schedule-item';
            div.innerHTML = `<strong>Restart at ${escapeHtml(restart)}</strong>`;
            restartSchedule.appendChild(div);
        });
    } else {
        restartSchedule.innerHTML = '<div class="text-muted">No restart schedule configured</div>';
    }
}

function formatUptime(seconds) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    } else if (minutes > 0) {
        return `${minutes}m ${secs}s`;
    } else {
        return `${secs}s`;
    }
}

async function controlMiner(action) {
    // Check if benchmark mode is active (extra safety check)
    const statusIndicator = document.getElementById('status-indicator');
    const isBenchmark = statusIndicator?.getAttribute('data-benchmark') === 'true';
    
    if (isBenchmark) {
        addActivity(`Mining controls are disabled during benchmark mode`, 'warning');
        return;
    }
    
    try {
        const response = await fetch(`/miner/${action}`, { method: 'POST' });
        const result = await response.json();
        
        if (response.ok) {
            addActivity(`Miner ${action} successful`, 'success');
        } else {
            addActivity(`Miner ${action} failed: ${result.message}`, 'error');
        }
        
        // Refresh data after action
        setTimeout(fetchTelemetry, 1000);
        
    } catch (error) {
        console.error(`Failed to ${action} miner:`, error);
        addActivity(`Failed to ${action} miner: ${error.message}`, 'error');
    }
}

// Initialize everything when DOM is ready
const initializeApp = () => {
    // Initialize theme
    initTheme();
    
    // Initialize miner controls
    const startBtn = document.getElementById('start-miner');
    const stopBtn = document.getElementById('stop-miner');
    const restartBtn = document.getElementById('restart-miner');
    
    if (startBtn) startBtn.addEventListener('click', () => controlMiner('start'));
    if (stopBtn) stopBtn.addEventListener('click', () => controlMiner('stop'));
    if (restartBtn) restartBtn.addEventListener('click', () => controlMiner('restart'));
    
    // Initialize activity log
    addActivity('Dashboard loaded successfully', 'success');
    
    // Add initial system information
    addActivity('Initializing RefurbMiner Dashboard...', 'info');
    updateRecentActivity();
    
    // Initialize dashboard
    showLoading();
    fetchTelemetry();
    // Keep the interval handle so it can be cleared when the tab is hidden —
    // avoids piling up polling in background tabs (browsers already throttle,
    // but explicit cleanup is cheap and correct).
    let pollTimer = setInterval(fetchTelemetry, 30000);
    window.addEventListener('pagehide', () => clearInterval(pollTimer));
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearInterval(pollTimer);
            pollTimer = undefined;
        } else if (!pollTimer) {
            fetchTelemetry();
            pollTimer = setInterval(fetchTelemetry, 30000);
        }
    });
};

// Initialize on DOM content loaded
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initializeApp);
} else {
    initializeApp();
}

