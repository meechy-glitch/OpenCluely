document.addEventListener('DOMContentLoaded', () => {    
    const logger = {
        info: (...args) => console.log('[SettingsWindowUI]', ...args)
    };

    // Get DOM elements
    const closeButton = document.getElementById('closeButton');
    const quitButton = document.getElementById('quitButton');
    const azureKeyInput = document.getElementById('azureKey');
    const azureRegionInput = document.getElementById('azureRegion');
    const geminiKeyInput = document.getElementById('geminiKey');
    const windowGapInput = document.getElementById('windowGap');
    const codingLanguageSelect = document.getElementById('codingLanguage');
    const activeSkillSelect = document.getElementById('activeSkill');
    const audioSourceSelect = document.getElementById('audioSource');
    const storyBankInput = document.getElementById('storyBank');
    const iconGrid = document.getElementById('iconGrid');

    // Check if window.api exists
    if (!window.api) {
        console.error('window.api not available');
        return;
    }

    // Request current settings when window opens
    const requestCurrentSettings = () => {
        if (window.electronAPI && window.electronAPI.getSettings) {
            window.electronAPI.getSettings().then(settings => {
                loadSettingsIntoUI(settings);
            }).catch(error => {
                console.error('Failed to get settings:', error);
            });
        }
    };

    // Close button handler
    if (closeButton) {
        closeButton.addEventListener('click', () => {
            window.api.send('close-settings');
        });
    }

    // Quit button handler with multiple attempts
    if (quitButton) {
        quitButton.addEventListener('click', () => {
            try {
                // Try multiple ways to quit the app
                if (window.api && window.api.send) {
                    window.api.send('quit-app');
                }
                
                // Also try the electron API if available
                if (window.electronAPI && window.electronAPI.quit) {
                    window.electronAPI.quit();
                }
                
                // Fallback: close the window
                setTimeout(() => {
                    window.close();
                }, 500);
                
            } catch (error) {
                console.error('Error quitting app:', error);
                window.close();
            }
        });
    }

    // Function to load settings into UI
    const loadSettingsIntoUI = (settings) => {
        if (settings.azureKey && azureKeyInput) azureKeyInput.value = settings.azureKey;
        if (settings.azureRegion && azureRegionInput) azureRegionInput.value = settings.azureRegion;
        if (settings.geminiKey && geminiKeyInput) geminiKeyInput.value = settings.geminiKey;
        if (settings.windowGap && windowGapInput) windowGapInput.value = settings.windowGap;
        
        // Set C++ as default if no coding language is specified
        if (codingLanguageSelect) {
            codingLanguageSelect.value = settings.codingLanguage || 'cpp';
        }
        
        if (settings.activeSkill && activeSkillSelect) activeSkillSelect.value = settings.activeSkill;

        // Default to microphone if unset (fully backward compatible).
        if (audioSourceSelect) audioSourceSelect.value = settings.audioSource || 'mic';

        // Story bank loads verbatim (may legitimately be empty).
        if (storyBankInput && typeof settings.storyBank === 'string') storyBankInput.value = settings.storyBank;

        // Handle icon selection
        const selectedIcon = settings.selectedIcon || settings.appIcon;
        if (selectedIcon && iconGrid) {
            const iconOptions = iconGrid.querySelectorAll('.icon-option');
            iconOptions.forEach(option => {
                if (option.dataset.icon === selectedIcon) {
                    option.classList.add('selected');
                } else {
                    option.classList.remove('selected');
                }
            });
        }

        // Values above were set on the (now hidden) native selects; refresh the
        // custom dropdown triggers so their visible labels match.
        if (window.__refreshCustomSelects) window.__refreshCustomSelects();
    };

    // Load settings when window opens
    window.api.receive('load-settings', (settings) => {
        loadSettingsIntoUI(settings);
    });

    // Listen for settings window shown event
    if (window.electronAPI && window.electronAPI.receive) {
        window.electronAPI.receive('settings-window-shown', () => {
            requestCurrentSettings();
        });

    // Listen for coding language changes from other windows via helper
    window.electronAPI.onCodingLanguageChanged((event, data) => {
            if (data && data.language && codingLanguageSelect) {
                codingLanguageSelect.value = data.language;
                if (window.__refreshCustomSelects) window.__refreshCustomSelects();
                console.log('Language updated from overlay window:', data.language);
            }
    });
    }

    // Save settings helper function
    const saveSettings = () => {
        const settings = {};
        if (azureKeyInput) settings.azureKey = azureKeyInput.value;
        if (azureRegionInput) settings.azureRegion = azureRegionInput.value;
        if (geminiKeyInput) settings.geminiKey = geminiKeyInput.value;
        if (windowGapInput) settings.windowGap = windowGapInput.value;
        if (codingLanguageSelect) settings.codingLanguage = codingLanguageSelect.value;
        if (activeSkillSelect) settings.activeSkill = activeSkillSelect.value;
        if (audioSourceSelect) settings.audioSource = audioSourceSelect.value;
        if (storyBankInput) settings.storyBank = storyBankInput.value;

        window.api.send('save-settings', settings);
    };

    // Add event listeners for all inputs
    const inputs = [
        azureKeyInput,
        azureRegionInput,
        geminiKeyInput,
        windowGapInput,
        storyBankInput
    ];

    inputs.forEach(input => {
        if (input) {
            input.addEventListener('change', saveSettings);
            input.addEventListener('blur', saveSettings);
        }
    });

    // Language selection handler
    if (codingLanguageSelect) {
        codingLanguageSelect.addEventListener('change', (e) => {
            const lang = e.target.value;
            // use electronAPI so main broadcast is consistent
            if (window.electronAPI && window.electronAPI.saveSettings) {
                window.electronAPI.saveSettings({ codingLanguage: lang });
            } else {
                // fallback
                saveSettings();
            }
        });
    }

    // Audio source selection handler — route through electronAPI so main can
    // switch the live capture path (mic sox <-> system loopback) immediately.
    if (audioSourceSelect) {
        audioSourceSelect.addEventListener('change', (e) => {
            const source = e.target.value;
            if (window.electronAPI && window.electronAPI.saveSettings) {
                window.electronAPI.saveSettings({ audioSource: source });
            } else {
                saveSettings();
            }
        });
    }

    // Skill selection handler
    if (activeSkillSelect) {
        activeSkillSelect.addEventListener('change', (e) => {
            saveSettings();
            // Also update the main window
            window.api.send('update-skill', e.target.value);
        });
    }

    // Initialize icon grid with correct paths
    const initializeIconGrid = () => {
        if (!iconGrid) return;

        const icons = [
            { key: 'terminal', name: 'Terminal', src: './assests/icons/terminal.png' },
            { key: 'activity', name: 'Activity', src: './assests/icons/activity.png' },
            { key: 'settings', name: 'Settings', src: './assests/icons/settings.png' }
        ];

        iconGrid.innerHTML = '';

        icons.forEach(icon => {
            const iconElement = document.createElement('div');
            iconElement.className = 'icon-option';
            iconElement.dataset.icon = icon.key;
            
            const img = document.createElement('img');
            img.src = icon.src;
            img.alt = icon.name;
            img.onload = () => {
                logger.info('Icon loaded successfully:', icon.src);
            };
            img.onerror = () => {
                console.error('Failed to load icon:', icon.src);
                // Try alternative paths
                const altPaths = [
                    `./assests/${icon.key}.png`,
                    `./assets/icons/${icon.key}.png`,
                    `./assets/${icon.key}.png`
                ];
                
                let pathIndex = 0;
                const tryNextPath = () => {
                    if (pathIndex < altPaths.length) {
                        img.src = altPaths[pathIndex];
                        pathIndex++;
                    } else {
                        img.style.display = 'none';
                        console.error('All icon paths failed for:', icon.key);
                    }
                };
                
                img.onload = () => {
                    logger.info('Icon loaded with alternative path:', img.src);
                };
                
                img.onerror = tryNextPath;
                tryNextPath();
            };
            
            const label = document.createElement('div');
            label.textContent = icon.name;
            
            iconElement.appendChild(img);
            iconElement.appendChild(label);
            
            // Click handler for icon selection
            iconElement.addEventListener('click', () => {                
                // Remove selection from all icons
                iconGrid.querySelectorAll('.icon-option').forEach(opt => {
                    opt.classList.remove('selected');
                });
                
                // Add selection to clicked icon
                iconElement.classList.add('selected');
                
                // Save the selection - this should trigger the app icon change
                window.api.send('save-settings', { selectedIcon: icon.key });
                
                // Show visual feedback
                iconElement.style.transform = 'scale(0.95)';
                setTimeout(() => {
                    iconElement.style.transform = 'scale(1)';
                }, 100);
            });
            
            iconGrid.appendChild(iconElement);
        });
    };

    // Initialize icon grid
    initializeIconGrid();

    // ── Content-protection fix: replace native <select> popups with in-DOM dropdowns ──
    // setContentProtection(true) (window.manager applyStealthMeasures) excludes the
    // Settings *window's* NSWindow from screen capture, but a native <select> popup —
    // especially with styled <option>s — is composited as a SEPARATE macOS surface
    // (its own popup window) that the parent's protection does NOT cover. That surface
    // is therefore visible to a remote viewer during a real Zoom/Meet screen share
    // even though the rest of Settings is hidden. There's no API to protect Chromium's
    // internal popup window, so we eliminate the separate surface entirely: render the
    // dropdown as ordinary DOM inside the (protected) window content, and keep the
    // native <select> as a hidden value store so all existing load/save/change logic
    // is unchanged. (This also subsumes the earlier local "lingering popup" glitch.)
    let customSelects = [];
    const closeAll = () => customSelects.forEach((cs) => cs && cs.close());

    const buildCustomSelect = (select) => {
        const wrapper = document.createElement('div');
        wrapper.className = 'custom-select';
        select.parentNode.insertBefore(wrapper, select);
        wrapper.appendChild(select); // native <select> kept in DOM but hidden via CSS

        const trigger = document.createElement('div');
        trigger.className = 'custom-select-trigger';
        trigger.setAttribute('role', 'button');
        trigger.setAttribute('tabindex', '0');
        const label = document.createElement('span');
        label.className = 'label';
        const chev = document.createElement('span');
        chev.className = 'chev';
        chev.textContent = '▾'; // ▾
        trigger.appendChild(label);
        trigger.appendChild(chev);
        wrapper.appendChild(trigger);

        const list = document.createElement('div');
        list.className = 'custom-select-options';
        wrapper.appendChild(list);

        const optionEls = Array.from(select.options).map((opt) => {
            const el = document.createElement('div');
            el.className = 'custom-option';
            el.textContent = opt.textContent;
            el.dataset.value = opt.value;
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                if (select.value !== opt.value) {
                    select.value = opt.value;
                    // Fire a real bubbling change so every existing handler (save,
                    // update-skill, live audio switch, etc.) runs exactly as before.
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                }
                sync();
                close();
            });
            list.appendChild(el);
            return el;
        });

        const sync = () => {
            const current = select.options[select.selectedIndex];
            label.textContent = current ? current.textContent : '';
            optionEls.forEach((el) => el.classList.toggle('selected', el.dataset.value === select.value));
        };
        const open = () => { closeAll(); wrapper.classList.add('open'); };
        const close = () => wrapper.classList.remove('open');
        const toggle = (e) => {
            e.stopPropagation();
            wrapper.classList.contains('open') ? close() : open();
        };
        trigger.addEventListener('click', toggle);
        trigger.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(e); }
        });

        sync();
        return { wrapper, sync, close };
    };

    customSelects = Array.from(document.querySelectorAll('select')).map(buildCustomSelect);
    // Refresh trigger labels when values are set programmatically (loadSettingsIntoUI).
    window.__refreshCustomSelects = () => customSelects.forEach((cs) => cs.sync());
    // Click anywhere else closes any open dropdown (generic click-outside-to-close).
    document.addEventListener('click', () => closeAll());
    // Escape closes an open dropdown first; the existing handler still closes the
    // window when none is open (capture phase runs before that bubble handler).
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && customSelects.some((cs) => cs.wrapper.classList.contains('open'))) {
            e.stopPropagation();
            closeAll();
        }
    }, true);

    // Request settings on load
    setTimeout(() => {
        requestCurrentSettings();
    }, 200);

    // ESC key to close
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            window.api.send('close-settings');
        }
    });
}); 
