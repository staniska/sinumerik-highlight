'use babel';

import View from './sinumerik';

// INT uses a signed 32-bit range and rounds exact halves away from zero.
export function intValue(value) {
    if (value == null || value === '') return NaN;
    const number = Number(value);
    const rounded = number < 0 ? -Math.round(-number) : Math.round(number);
    if (rounded < -2147483648 || rounded > 2147483647) return NaN;
    return rounded === 0 ? 0 : rounded;
}

//INT REAL BOOL CHAR STRING AXIS FRAME
export function parseDefPart(str) {
    const returnDef = {};
    str = str.trim().split(/\s+/).filter(word => word !== 'CHAN');
    if (str.length != 2) {
        return false;
    }
    if (str[0] == 'REAL' ||
        str[0] == 'INT' ||
        str[0] == 'CHAR' ||
        str[0] == 'AXIS' ||
        str[0] == 'FRAME' ||
        str[0] == 'BOOL' ||
        /^STRING\[\d+\]$/.test(str[0])) {
        returnDef.type = str[0].toLowerCase();
    } else {
        return false;
    }
    const nameMatch = str[1].match(/[a-zA-Z_][a-zA-Z_]\w*/);
    if (nameMatch && nameMatch[0].length == str[1].length) {
        returnDef.name = str[1];
    } else {
        return false;
    }
    return returnDef;
}

// Split declarations at commas and end at a comment outside a string literal.
export function parseDefList(text, defaultValue = 0) {
    const header = text.trim().match(/^(?:CHAN\s+)?(\S+)\s+(.+)$/);
    if (!header) return null;
    const [, typeName, body] = header;
    const entries = [];
    let start = 0;
    let end = body.length;
    for (const token of body.matchAll(/"[^"]*"|[",;]/g)) {
        if (token[0] === '"') return null;
        if (token[0] !== ',' && token[0] !== ';') continue;
        if (token[0] === ';') {
            end = token.index;
            break;
        }
        entries.push(body.slice(start, token.index));
        start = token.index + 1;
    }
    entries.push(body.slice(start, end));

    const variables = [];
    for (const entry of entries) {
        const equals = entry.indexOf('=');
        const name = equals < 0 ? entry : entry.slice(0, equals);
        const array = name.trim().match(/^(\w+)\[\s*(\d+)\s*\]$/);
        const declaration = parseDefPart(typeName + ' ' + (array ? array[1] : name.trim()));
        if (!declaration) return null;
        const {type} = declaration;
        if (array) {
            const length = Number(array[2]);
            if (!['int', 'real'].includes(type) || equals >= 0 || length < 1 || length > 32767) return null;
            variables.push({...declaration, value: Array(length).fill(0)});
            continue;
        }
        const initializer = equals < 0 ? undefined : entry.slice(equals + 1).trim();
        if (initializer === '') return null;
        if (initializer !== undefined && (type === 'real' || type === 'int') &&
            !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(initializer)) return null;

        let value = initializer ?? (type === 'axis' && defaultValue === 0 ? null : defaultValue);
        if (type === 'real') value = parseFloat(value);
        if (type === 'int') {
            value = intValue(initializer ?? 0);
            if (Number.isNaN(value)) return null;
        }
        if (type.startsWith('string') && typeof value === 'string') value = value.replace(/^"|"$/g, '');
        variables.push({...declaration, value});
    }
    return variables;
}

export function checkDef(str, programName, variables, programRow) {
    const text = str.trim();
    if (/^PROC\s/.test(text)) {

        try {
            str = str.substring(str.match(/\(/).index + 1, str.match(/\)/).index);
            const parameters = str.trim()
                ? str.split(',').map(part => parseDefPart(part.trim().replace(/\s+/g, ' ')))
                : [];
            const errors = View.sinumerikView.parseData.errors;
            if (parameters.includes(false)) {
                errors.push({text: `PROC parse error. Definitions divided incorrectly. ${programName} row ${programRow + 1}`, row: programRow});
                return;
            }
            if (variables.length > parameters.length) {
                errors.push({text: `PROC parse error. Too many variables. ${programName} row ${programRow + 1}`, row: programRow});
            }
            for (const [i, {name, type}] of parameters.entries()) {
                const supplied = variables[i] !== undefined;
                const argument = variables[i] ?? (type.startsWith('string') ? '' : 0);
                let value = argument;
                if (type === 'real') value = parseFloat(argument);
                if (type === 'int') value = intValue(argument);
                if (Number.isNaN(value)) {
                    errors.push({text: `Invalid argument for ${name}. ${programName} row ${programRow + 1}`, row: programRow});
                    if (type === 'int') return false;
                }
                View.sinumerikView.parseData.variables[programName][name] = {name, type, value, parameterIndex: i + 1, supplied};
                View.sinumerikView.parseData.variablesDirty?.add(name);
            }
        } catch (e) {
            View.sinumerikView.parseData.errors.push({
                text: `PROC parse error. ${programName} row ${programRow + 1}`,
                row: programRow
            });
        }
    }

    if (/^DEF\s/.test(text)) {
        const pd = View.sinumerikView.parseData;
        const declarations = parseDefList(text.slice(4));
        if (!declarations) {
            pd.errors.push({
                text: `DEF parse error. ${programName} row ${programRow + 1}`,
                row: programRow
            });
            return;
        }
        for (const variable of declarations) {
            pd.variables[programName][variable.name] = variable;
            pd.variablesDirty?.add(variable.name);
        }
    }
}
