# SonarQube Cloud Setup

Night Shift ships ready for SonarQube Cloud analysis via [sonar-project.properties](../sonar-project.properties) and [.github/workflows/sonar.yml](../.github/workflows/sonar.yml). The workflow skips cleanly when `SONAR_TOKEN` is unset so forks and pull requests never fail red.

## Enable in 3 Steps

1. Sign in to [SonarQube Cloud](https://sonarcloud.io) and import `ashhhcodes/night-shift` (choose **GitHub Actions** as the analysis method, not Automatic Analysis, since `.github/workflows/sonar.yml` runs the scan).
2. Confirm `sonar.organization` and `sonar.projectKey` in [sonar-project.properties](../sonar-project.properties) match your SonarQube Cloud project (`ashhhcodes` / `ashhhcodes_night-shift`).
3. Add repository secret `SONAR_TOKEN` in **GitHub Settings → Secrets and variables → Actions**.

## Optional: Add the Quality Gate Badge to `README.md`

Once the first scan completes on `main`, copy your real badge snippet from SonarQube Cloud (**Project Information → Get project badges**), which looks like:

```markdown
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=ashhhcodes_night-shift&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=ashhhcodes_night-shift)
```
