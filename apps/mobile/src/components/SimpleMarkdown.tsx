import React from "react";
import { StyleSheet, Text, View } from "react-native";

import { useTheme } from "../theme/tokens";

interface Props {
  markdown: string;
}

function renderInlineBold(text: string, color: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <Text key={idx} style={[styles.bold, { color }]}>
          {part.slice(2, -2)}
        </Text>
      );
    }
    return <Text key={idx}>{part}</Text>;
  });
}

export function SimpleMarkdown({ markdown }: Props) {
  const theme = useTheme();
  const lines = markdown.split(/\r?\n/);

  return (
    <View style={styles.container}>
      {lines.map((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line) {
          return <View key={idx} style={styles.spacer} />;
        }
        if (line.startsWith("### ")) {
          return (
            <Text key={idx} style={[styles.h3, { color: theme.text }]}>
              {line.slice(4)}
            </Text>
          );
        }
        if (line.startsWith("## ") || line.startsWith("# ")) {
          const text = line.replace(/^#+\s+/, "");
          return (
            <Text key={idx} style={[styles.h2, { color: theme.text }]}>
              {text}
            </Text>
          );
        }
        if (line.startsWith("- ") || line.startsWith("* ")) {
          return (
            <View key={idx} style={styles.bulletRow}>
              <Text style={[styles.bulletDot, { color: theme.primary }]}>•</Text>
              <Text style={[styles.body, { color: theme.textSecondary }]}>
                {renderInlineBold(line.slice(2), theme.text)}
              </Text>
            </View>
          );
        }
        return (
          <Text key={idx} style={[styles.body, { color: theme.textSecondary }]}>
            {renderInlineBold(line, theme.text)}
          </Text>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
  },
  spacer: {
    height: 6,
  },
  h2: {
    fontSize: 17,
    fontWeight: "700",
    marginTop: 8,
    marginBottom: 2,
  },
  h3: {
    fontSize: 15,
    fontWeight: "700",
    marginTop: 6,
  },
  bulletRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingLeft: 4,
  },
  bulletDot: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "700",
  },
  body: {
    flex: 1,
    fontSize: 14.5,
    lineHeight: 22,
  },
  bold: {
    fontWeight: "700",
  },
});
